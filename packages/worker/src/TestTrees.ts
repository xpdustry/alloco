import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { onTestFinished } from "@effect/vitest";
import * as TarStream from "tar-stream";
import * as Yazl from "yazl";

import { bytesOf } from "./Codecs.ts";
import { type Output, run } from "./WorkerCli.ts";

/** A tree of many folders takes a while to go. */
const CLEANUP_MS = 120_000;

export const scratch = (): string => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "alloco-contained-"));
  onTestFinished(() => {
    NodeFS.chmodSync(dir, 0o700);
    makeRemovable(dir);
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }, CLEANUP_MS);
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

const sh = (command: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(command, args, { encoding: "utf8" });

export const HAS_XFS = ["mkfs.xfs", "xfs_quota"].every(
  (tool) => NodeChildProcess.spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0,
);

/** A fresh XFS with project quotas, mounted until the test ends. */
export const xfs = () => {
  const dir = scratch();
  const image = NodePath.join(dir, "xfs.img");
  const mount = NodePath.join(dir, "mnt");
  NodeFS.mkdirSync(mount);
  sh("truncate", "-s", "320M", image);
  sh("mkfs.xfs", "-q", image);
  sh("mount", "-o", "loop,prjquota", image, mount);
  onTestFinished(() => {
    sh("umount", mount);
  });
  return {
    mount,
    /** Makes `dir` project `id`'s, everything below it charged to it. */
    project: (path: string, id: number) =>
      sh("xfs_quota", "-x", "-c", `project -s -p ${path} ${id}`, mount),
    limit: (id: number, kib: number) =>
      sh("xfs_quota", "-x", "-c", `limit -p bhard=${kib}k ${id}`, mount),
    /** Project `id`'s usage, in KiB, everything written so far allocated. */
    used: (id: number) => {
      sh("sync", "-f", mount);
      const report = sh("xfs_quota", "-x", "-c", "report -p -N -b", mount);
      const line = report.split("\n").find((row) => row.trim().startsWith(`#${id} `));
      return Number(line?.trim().split(/\s+/u)[1] ?? "0");
    },
  };
};

export const failureOf = async (run: () => unknown): Promise<unknown> => {
  try {
    await run();
    return undefined;
  } catch (error) {
    return error;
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
  const code = await run(args, output);
  const line = stderr.trim().split("\n").at(-1) ?? "";
  const parsed: unknown = JSON.parse(line.replace(/^alloco-result /u, ""));
  return { code, stdout, line, result: isRecord(parsed) ? parsed : {} };
};

export const runJob = (job: string, input: unknown) => runWorker(job, JSON.stringify(input));

/** A seeded random source: the same seed makes the same case again. */
export class Rng {
  #state: number;
  constructor(seed: number) {
    // xorshift's first draws barely move between neighbouring seeds: hash the seed (lowbias32) first.
    let x = seed >>> 0;
    x = Math.imul(x ^ (x >>> 16), 0x7feb_352d);
    x = Math.imul(x ^ (x >>> 15), 0x846c_a68b);
    this.#state = (x ^ (x >>> 16)) >>> 0 || 1;
  }
  next() {
    let x = this.#state;
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    this.#state = x;
    return x / 0x1_0000_0000;
  }
  int(n: number) {
    return Math.floor(this.next() * n);
  }
  chance(p: number) {
    return this.next() < p;
  }
  pick<A>(items: ReadonlyArray<A>): A {
    const picked = items[this.int(items.length)];
    if (picked === undefined) throw new Error("nothing to pick from");
    return picked;
  }
}
