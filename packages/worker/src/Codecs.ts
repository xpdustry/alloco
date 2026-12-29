import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeStream from "node:stream";

export const bytesOf = async function* (stream: AsyncIterable<unknown>): AsyncGenerator<Buffer> {
  for await (const chunk of stream) {
    if (!(chunk instanceof Uint8Array)) throw new TypeError("a byte stream carried something else");
    yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
};

const IO_BUFFER = 1024 * 1024;

/** The whole file, whatever was read of it before. */
export const readFrom = async function* (fd: number): AsyncGenerator<Buffer> {
  for (let position = 0; ;) {
    const buffer = Buffer.allocUnsafe(IO_BUFFER);
    const read = NodeFS.readSync(fd, buffer, 0, buffer.length, position);
    if (read === 0) return;
    position += read;
    yield buffer.subarray(0, read);
  }
};

export type Format = "tar" | "gzip" | "bzip2" | "xz" | "zstd" | "zip";
export type Compression = Exclude<Format, "tar" | "zip">;

const MAGICS: ReadonlyArray<readonly [hex: string, Format]> = [
  ["504b0304", "zip"],
  ["504b0506", "zip"],
  ["1f8b", "gzip"],
  ["425a68", "bzip2"],
  ["fd377a585a00", "xz"],
  ["28b52ffd", "zstd"],
];

export const sniff = (head: Buffer): Format =>
  MAGICS.find(([magic]) => head.toString("hex").startsWith(magic))?.[1] ?? "tar";

const STDERR_TAIL = 2048;

/** Runs a compressor over `source`. Anything it says is a failure: bzip2 only warns of garbage. */
const through = async function* (
  [command, ...args]: readonly [string, ...ReadonlyArray<string>],
  source: AsyncIterable<Uint8Array>,
): AsyncGenerator<Buffer> {
  const child = NodeChildProcess.spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
  let said = "";
  child.stderr.setEncoding("utf8").on("data", (data: string) => {
    said = (said + data).slice(-STDERR_TAIL);
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const input = NodeStream.Readable.from(source, { objectMode: false });
  let broken: unknown;
  const fed = NodeStream.promises.pipeline(input, child.stdin).catch((error: unknown) => {
    // A command that stopped reading says why itself.
    if (!(error instanceof Error && "code" in error && error.code === "EPIPE")) broken = error;
  });
  try {
    yield* bytesOf(child.stdout);
    const [code] = await Promise.all([exited, fed]);
    if (broken !== undefined) throw broken;
    if (code !== 0 || said.trim() !== "") {
      throw new Error(`${command}: ${said.trim() === "" ? `exit ${code}` : said.trim()}`);
    }
  } finally {
    input.destroy();
    child.kill();
    await Promise.allSettled([fed, exited]);
  }
};

/** Each bounds the memory an archive can ask for. */
const DECOMPRESS = {
  gzip: ["gzip", "-dc"],
  bzip2: ["bzip2", "-dc"],
  xz: ["xz", "-dc", "-T1", "--memlimit-decompress=256MiB"],
  zstd: ["zstd", "-dcq", "--memory=64MB"],
} as const;

export const decompressed = (compression: Compression, source: AsyncIterable<Uint8Array>) =>
  through(DECOMPRESS[compression], source);

/** At most 4 threads, to stay far below a worker's pids limit. */
const ZSTD_THREADS = Math.min(4, NodeOS.availableParallelism());

const COMPRESS = {
  gzip: ["gzip", "-c"],
  xz: ["xz", "-c", "-T1"],
  zstd: ["zstd", "-3", `-T${ZSTD_THREADS}`, "-qc"],
} as const;

export const compressed = (compression: keyof typeof COMPRESS, source: AsyncIterable<Uint8Array>) =>
  through(COMPRESS[compression], source);

/** What `bytes` can grow to: `ZSTD_COMPRESSBOUND` in `zstd.h`. */
export const zstdBound = (bytes: number) =>
  bytes +
  Math.floor(bytes / 256) +
  (bytes < 128 * 1024 ? Math.floor((128 * 1024 - bytes) / 2048) : 0);
