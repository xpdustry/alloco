import * as NodeChildProcess from "node:child_process";
import type * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeStream from "node:stream";
import * as NodeZlib from "node:zlib";

export const bytesOf = async function* (
  stream: AsyncIterable<unknown>,
): AsyncGenerator<Uint8Array> {
  for await (const chunk of stream) {
    if (!(chunk instanceof Uint8Array)) throw new TypeError("a byte stream carried something else");
    yield chunk;
  }
};

const IO_BUFFER = 1024 * 1024;

export const readFrom = async function* (fd: number): AsyncGenerator<Buffer> {
  const buffer = Buffer.allocUnsafe(IO_BUFFER);
  let position = 0;
  for (;;) {
    const read = NodeFS.readSync(fd, buffer, 0, buffer.length, position);
    if (read === 0) return;
    position += read;
    yield Buffer.from(buffer.subarray(0, read));
  }
};

export const readDigesting = async function* (
  fd: number,
  digest: NodeCrypto.Hash,
): AsyncGenerator<Buffer> {
  for await (const chunk of readFrom(fd)) {
    digest.update(chunk);
    yield chunk;
  }
};

export type Format = "tar" | "gzip" | "bzip2" | "xz" | "zstd" | "zip";

const MAGICS: ReadonlyArray<readonly [Buffer, Format]> = [
  [Buffer.from("PK\x03\x04", "latin1"), "zip"],
  [Buffer.from("PK\x05\x06", "latin1"), "zip"],
  [Buffer.from([0x1f, 0x8b]), "gzip"],
  [Buffer.from("BZh", "latin1"), "bzip2"],
  [Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]), "xz"],
  [Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), "zstd"],
];

export const sniff = (head: Buffer): Format =>
  MAGICS.find(([magic]) => head.subarray(0, magic.length).equals(magic))?.[1] ?? "tar";

// Cap zstd decode window at 2^26 bytes (64 MiB) and xz memory at 256 MiB to block decompression bombs.
const ZSTD_WINDOW_LOG_MAX = 26;
const XZ_MEMLIMIT = "256MiB";
const STDERR_TAIL = 2048;

const TRAILING = "bytes follow the compressed stream";

const through = (
  source: AsyncIterable<Uint8Array>,
  transform: NodeStream.Transform,
): AsyncIterable<Uint8Array> => {
  const input = NodeStream.Readable.from(source, { objectMode: false });
  NodeStream.pipeline(input, transform, () => undefined);
  return transform;
};

// Reject trailing garbage after compressed streams (node:zlib zstd silently ignores it).
const decoding = async function* (
  source: AsyncIterable<Uint8Array>,
  decoder: NodeZlib.Gunzip | NodeZlib.ZstdDecompress,
): AsyncGenerator<Uint8Array> {
  let fed = 0;
  const counted = async function* () {
    for await (const chunk of source) {
      fed += chunk.byteLength;
      yield chunk;
    }
  };
  yield* bytesOf(through(counted(), decoder));
  if (decoder.bytesWritten < fed) throw new Error(TRAILING);
};

// Fail on non-zero exit or any stderr output (bzip2 only warns on trailing garbage and exits 0).
const viaProcess = async function* (
  command: string,
  args: ReadonlyArray<string>,
  source: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  const child = NodeChildProcess.spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (data: string) => {
    stderr = (stderr + data).slice(-STDERR_TAIL);
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });
  // Early teardown may leave without awaiting `exited`; prevent an unhandled rejection if spawn fails.
  exited.catch(() => undefined);
  const input = NodeStream.Readable.from(source, { objectMode: false });
  const fed = NodeStream.promises.pipeline(input, child.stdin).then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    for await (const chunk of child.stdout) {
      if (chunk instanceof Uint8Array) yield chunk;
    }
    const code = await exited;
    if (code !== 0 || stderr.trim() !== "") {
      throw new Error(
        `${command}: ${stderr.trim() === "" ? `exit ${String(code)}` : stderr.trim()}`,
      );
    }
    const feeding = await fed;
    if (feeding !== undefined) throw feeding;
  } finally {
    input.destroy();
    child.stdin.destroy();
    child.stdout.destroy();
    if (child.exitCode === null) child.kill();
    await Promise.allSettled([fed, exited]);
  }
};

export const decompressed = (
  raw: AsyncIterable<Uint8Array>,
  format: Exclude<Format, "zip">,
): AsyncIterable<Uint8Array> => {
  switch (format) {
    case "tar":
      return raw;
    case "gzip":
      return decoding(raw, NodeZlib.createGunzip());
    case "zstd":
      return decoding(
        raw,
        NodeZlib.createZstdDecompress({
          params: { [NodeZlib.constants.ZSTD_d_windowLogMax]: ZSTD_WINDOW_LOG_MAX },
        }),
      );
    case "bzip2":
      return viaProcess("bzip2", ["-d", "-c"], raw);
    case "xz":
      return viaProcess("xz", ["-d", "-c", "-T1", `--memlimit-decompress=${XZ_MEMLIMIT}`], raw);
  }
};

/**
 * zstd's worst case for `bytes` of input, `ZSTD_COMPRESSBOUND` in `zstd.h`: what one frame of
 * incompressible data can grow to.
 */
export const zstdBound = (bytes: number) =>
  bytes +
  Math.floor(bytes / 256) +
  (bytes < 128 * 1024 ? Math.floor((128 * 1024 - bytes) / 2048) : 0);

/** zstd's compression threads: the CPUs a worker may use, at most 4 to stay far below its pids limit. */
const ZSTD_THREADS = Math.min(4, NodeOS.availableParallelism());

export const compressed = (
  tar: AsyncIterable<Uint8Array>,
  compression: "none" | "gzip" | "xz" | "zstd",
): AsyncIterable<Uint8Array> => {
  switch (compression) {
    case "none":
      return tar;
    case "gzip":
      return through(tar, NodeZlib.createGzip());
    case "zstd":
      // The `zstd` CLI: several times faster than `node:zlib` at the same level and ratio.
      return viaProcess("zstd", ["-3", `-T${ZSTD_THREADS}`, "-q", "-c"], tar);
    case "xz":
      return viaProcess("xz", ["-z", "-c", "-T1"], tar);
  }
};
