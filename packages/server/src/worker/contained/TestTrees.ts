import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { assert, onTestFinished } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TarStream from "tar-stream";
import * as Yazl from "yazl";

import * as Walks from "#host/Walks.ts";

import { bytesOf, zstdBound } from "./Codecs.ts";
import { JOURNAL_KEY_ENV } from "./Protocol.ts";
import { type Output, run } from "./Run.ts";
import { archiveTally } from "./Tar.ts";
import { backup } from "./Volume.ts";

export const TEST_KEY = Buffer.alloc(32, 7);

export const TEST_SWEEP = { key: TEST_KEY, keep: [] };

export const scratch = (): string => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "alloco-contained-"));
  onTestFinished(() => {
    NodeFS.chmodSync(dir, 0o700);
    makeRemovable(dir);
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
};

const makeRemovable = (dir: string) => {
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = NodePath.join(dir, entry.name);
    NodeFS.chmodSync(path, 0o700);
    makeRemovable(path);
  }
};

export const put = (root: string, rel: string, contents: string | Uint8Array) => {
  const path = NodePath.join(root, rel);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, contents);
};

export const tree = (root: string): Record<string, string> => {
  const found: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const name of NodeFS.readdirSync(dir).toSorted()) {
      const path = NodePath.join(dir, name);
      const child = rel === "" ? name : `${rel}/${name}`;
      const stat = NodeFS.lstatSync(path);
      if (stat.isSymbolicLink()) found[child] = `-> ${NodeFS.readlinkSync(path)}`;
      else if (stat.isFIFO()) found[child] = "|";
      else if (stat.isDirectory()) {
        found[child] = "/";
        walk(path, child);
      } else found[child] = NodeFS.readFileSync(path, "utf8");
    }
  };
  walk(root, "");
  return found;
};

/**
 * The tar the worker writes for `root` against what the walk reserved for it, and its compressed
 * archive held to zstd's bound of that reservation, as the host holds it.
 */
export const measured = Effect.fn("measured")(function* (root: string) {
  const tally = archiveTally();
  const walked = yield* Walks.measure(root, undefined, tally.visit);
  assert.isUndefined(walked.unmeasured);
  const archive = NodePath.join(NodePath.dirname(root), "archive.tar.zst");
  const maxBytes = zstdBound(tally.bytes());
  yield* Effect.promise(() =>
    backup({ volume: root, archive, exclude: [], leaveOut: [], maxBytes, snapshot: null }),
  );
  assert.isAtMost(NodeFS.statSync(archive).size, maxBytes);
  const written = NodeZlib.zstdDecompressSync(NodeFS.readFileSync(archive)).byteLength;
  NodeFS.rmSync(archive);
  return { reserved: tally.bytes(), written };
});

export const modeOf = (path: string) => NodeFS.lstatSync(path).mode & 0o7777;

export interface Member {
  readonly name: string;
  readonly type?: TarStream.Header["type"];
  readonly content?: string;
  readonly link?: string;
  readonly mode?: number;
  readonly uid?: number;
  readonly pax?: Record<string, string>;
  readonly mtime?: Date;
}

const EPOCH = new Date(Date.UTC(2020, 0, 2, 3, 4, 5));

const collect = async (stream: AsyncIterable<unknown>) => {
  const chunks: Array<Uint8Array> = [];
  for await (const chunk of bytesOf(stream)) chunks.push(chunk);
  return Buffer.concat(chunks);
};

export const tarOf = async (...members: ReadonlyArray<Member>): Promise<Buffer> => {
  const pack = TarStream.pack();
  const out = collect(pack);
  for (const member of members) {
    const type = member.type ?? (member.name.endsWith("/") ? "directory" : "file");
    const content = Buffer.from(member.content ?? "");
    const header = {
      name: member.name,
      type,
      // A type bit tar-stream masks off keeps a zero mode zero.
      mode: (member.mode ?? (type === "directory" ? 0o755 : 0o644)) | 0x8000,
      uid: member.uid ?? 1000,
      gid: 1000,
      mtime: member.mtime ?? EPOCH,
      size: type === "file" ? content.length : 0,
      linkname: member.link ?? "",
      pax: member.pax ?? null,
    };
    if (type === "file") pack.entry(header, content);
    else pack.entry(header);
  }
  pack.finalize();
  return out;
};

export const zipOf = async (...members: ReadonlyArray<Member>): Promise<Buffer> => {
  const zip = new Yazl.ZipFile();
  const out = collect(zip.outputStream);
  for (const member of members) {
    const options = { mtime: member.mtime ?? EPOCH };
    const type = member.type ?? (member.name.endsWith("/") ? "directory" : "file");
    if (type === "directory") {
      zip.addEmptyDirectory(member.name, { ...options, mode: 0o40755 });
    } else if (type === "symlink") {
      zip.addBuffer(Buffer.from(member.link ?? ""), member.name, {
        ...options,
        mode: 0o120777,
        compress: false,
      });
    } else if (type === "fifo") {
      zip.addBuffer(Buffer.alloc(0), member.name, { ...options, mode: 0o10644 });
    } else {
      zip.addBuffer(Buffer.from(member.content ?? ""), member.name, {
        ...options,
        mode: 0o100000 | (member.mode ?? 0o644),
      });
    }
  }
  zip.end();
  return out;
};

export const compressedAs = (format: "gz" | "xz" | "zst" | "bz2", raw: Buffer): Buffer => {
  switch (format) {
    case "gz":
      return NodeZlib.gzipSync(raw);
    case "zst":
      return NodeZlib.zstdCompressSync(raw);
    case "xz":
      return NodeChildProcess.execFileSync("xz", ["-z", "-c"], { input: raw });
    case "bz2":
      return NodeChildProcess.execFileSync("bzip2", ["-z", "-c"], { input: raw });
  }
};

export interface Ran {
  readonly code: number;
  readonly stdout: string;
  readonly line: string;
  readonly result: Record<string, unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export const runWorker = async (...args: ReadonlyArray<string>): Promise<Ran> => {
  let stdout = "";
  let stderr = "";
  const output: Output = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  };
  const code = await run(args, output, { [JOURNAL_KEY_ENV]: TEST_KEY.toString("hex") });
  const line = stderr.trim().split("\n").at(-1) ?? "";
  const parsed: unknown = JSON.parse(line.replace(/^alloco-result /u, ""));
  return { code, stdout, line, result: isRecord(parsed) ? parsed : {} };
};

export const runJob = (job: string, input: unknown) => runWorker(job, JSON.stringify(input));
