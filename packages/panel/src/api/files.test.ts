import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ANY_VERSION,
  blockedByModes,
  fileContentQuery,
  fileDownloadHref,
  replacedEntries,
  landingUnknown,
  readFileRange,
  uploadFile,
} from "./files.ts";
import { keys } from "./keys.ts";
import { ProblemError } from "./problem.ts";

describe("a removal the volume's modes blocked", () => {
  const failed = (detail: string) =>
    new ProblemError(
      {
        type: "https://alloco.dev/problems/validation",
        status: 422,
        title: "Invalid",
        code: "files_command_failed",
        detail,
      },
      422,
    );

  it("is told apart from any other failure of the helper", () => {
    expect(
      blockedByModes(failed("rm: cannot remove '/data/world/locked/a': Permission denied")),
    ).toBe(true);
    expect(blockedByModes(failed("rm: cannot remove '/data/x': Operation not permitted"))).toBe(
      true,
    );
    expect(blockedByModes(failed("rm: cannot remove '/data/x': Device or resource busy"))).toBe(
      false,
    );
    expect(blockedByModes(new ProblemError(undefined, 503))).toBe(false);
  });
});

describe("an extraction refused over entries already there", () => {
  const conflict = (body: Readonly<Record<string, unknown>>) =>
    new ProblemError(
      { type: "https://alloco.dev/problems/conflict", status: 409, title: "Conflict", ...body },
      409,
    );

  it("says how many it would replace, and nothing for any other refusal", () => {
    const there = { code: "already_exists", detail: "2 entries already exist in /data." };
    expect(replacedEntries(conflict({ ...there, entries: 2 }))).toBe(2);
    expect(replacedEntries(conflict(there))).toBeNull();
    expect(
      replacedEntries(conflict({ code: "stale_revision", detail: "x", entries: 2 })),
    ).toBeNull();
    expect(replacedEntries(new ProblemError(undefined, 503))).toBeNull();
  });
});

describe("reading a file", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens an empty file as empty text: its 200 carries no body at all", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(null, {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": "0",
            etag: '"e3b0"',
          },
        }),
    );
    const { queryFn } = fileContentQuery("unt_1", "/data/new.txt");
    const read = await queryFn?.({
      queryKey: keys.fileContent("unt_1", "/data/new.txt"),
      signal: new AbortController().signal,
      meta: undefined,
      client: new QueryClient(),
    });
    expect(read).toEqual({
      content: { kind: "text", text: "", bom: false, eol: "\n" },
      version: '"e3b0"',
    });
  });
});

describe("downloading a file", () => {
  it("names the streaming endpoint, the path query-encoded", () => {
    expect(fileDownloadHref("unt_1", "/data/world/région 1 & co.mca")).toBe(
      "/v1/units/unt_1/files/download?path=%2Fdata%2Fworld%2Fr%C3%A9gion+1+%26+co.mca",
    );
  });
});

describe("uploading a file", () => {
  const UPLOAD = "upl_1";
  const OPERATION = "op_1";
  const STALE = {
    type: "https://alloco.dev/problems/conflict",
    title: "Request conflicts with the current state",
    code: "stale_revision",
    detail: "/data/world.zip changed since it was read.",
  } as const;
  const operation = (state: "running" | "done" | "failed", problem: unknown = null) => ({
    cursor: "c1",
    operation: {
      id: OPERATION,
      kind: "files.upload",
      actor: "system",
      state,
      scope: "unit:unt_1",
      error: problem === null ? null : STALE.detail,
      problem,
      steps: [],
      outputCursor: null,
      createdAt: "2026-12-06T12:00:00Z",
      finishedAt: state === "running" ? null : "2026-12-06T12:00:01Z",
    },
  });
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  /** The node taking the upload, failing its chunk with `chunk`, and answering its operation reads with `reads`. */
  const node = (reads: ReadonlyArray<() => Response>, chunk = 200) => {
    const calls: Array<string> = [];
    let polled = 0;
    vi.stubGlobal("fetch", (request: Request) => {
      const { pathname } = new URL(request.url);
      calls.push(`${request.method} ${pathname}`);
      if (request.method === "POST" && pathname === "/v1/units/unt_1/uploads") {
        return Promise.resolve(
          json(201, {
            id: UPLOAD,
            path: "/data/world.zip",
            offset: 0,
            totalBytes: 3,
            chunkBytes: 1024,
            expiresAt: "2026-12-07T12:00:00Z",
          }),
        );
      }
      if (request.method === "PUT") {
        return Promise.resolve(
          chunk === 200
            ? json(200, {
                id: UPLOAD,
                path: "/data/world.zip",
                offset: 3,
                totalBytes: 3,
                chunkBytes: 1024,
                expiresAt: "2026-12-07T12:00:00Z",
              })
            : new Response("bad gateway", { status: chunk }),
        );
      }
      if (request.method === "POST") return Promise.resolve(json(202, { operationId: OPERATION }));
      if (request.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
      const answer = reads[Math.min(polled, reads.length - 1)];
      polled += 1;
      return Promise.resolve(answer?.() ?? new Response(null, { status: 500 }));
    });
    return calls;
  };
  const send = () =>
    uploadFile(
      "unt_1",
      "/data/world.zip",
      new File(["abc"], "world.zip"),
      ANY_VERSION,
      () => undefined,
      () => undefined,
    );
  const aborted = (calls: ReadonlyArray<string>) => calls.includes(`DELETE /v1/uploads/${UPLOAD}`);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps an accepted upload through failed reads of its landing", async () => {
    const calls = node([
      () => json(200, operation("running")),
      () => new Response("bad gateway", { status: 502 }),
      () => json(200, operation("done")),
    ]);
    await expect(send()).resolves.toEqual({ operationId: OPERATION });
    expect(aborted(calls)).toBe(false);
  });

  it("never aborts an accepted upload it can no longer follow", async () => {
    const calls = node([() => new Response("gone", { status: 404 })]);
    const lost = await send().catch((error: unknown) => error);
    expect(lost).toMatchObject({ status: 404 });
    expect(landingUnknown(lost)).toBe(true);
    expect(aborted(calls)).toBe(false);
  });

  it("aborts an upload the node refused to land, or that failed before it was accepted", async () => {
    const refused = node([() => json(200, operation("failed", STALE))]);
    const stale = await send().catch((error: unknown) => error);
    expect(stale).toMatchObject({ code: "stale_revision" });
    expect(landingUnknown(stale)).toBe(false);
    expect(aborted(refused)).toBe(true);
    const unsent = node([], 502);
    await expect(send()).rejects.toMatchObject({ status: 502 });
    expect(aborted(unsent)).toBe(true);
  });
});

describe("a range read a node or proxy answered with the whole file", () => {
  const MiB = 1024 * 1024;
  /** A 64 MiB file sent whole, counting the bytes the browser read of it. */
  const whole = (headers: Readonly<Record<string, string>>) => {
    const sent = { bytes: 0, cancelled: false };
    const chunk = new Uint8Array(MiB).map((_, index) => index % 251);
    vi.stubGlobal("fetch", async () => {
      let left = 64;
      const body = new ReadableStream<Uint8Array>({
        pull: (controller) => {
          if (left === 0) return controller.close();
          left -= 1;
          sent.bytes += chunk.length;
          controller.enqueue(chunk.slice());
        },
        cancel: () => {
          sent.cancelled = true;
        },
      });
      return new Response(body, { status: 200, headers });
    });
    return sent;
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads only up to the span asked for, then stops the download", async () => {
    const sent = whole({ "content-length": String(64 * MiB) });
    const read = await readFileRange("unt_1", "/data/latest.log", { from: MiB + 3, to: MiB + 10 });
    expect(read).toEqual({
      // Each MiB repeats bytes 0, 1, 2… up to 250.
      bytes: Uint8Array.from([3, 4, 5, 6, 7, 8, 9]),
      start: MiB + 3,
      size: 64 * MiB,
    });
    expect(sent.bytes).toBeLessThanOrEqual(4 * MiB);
    expect(sent.cancelled).toBe(true);
  });

  it("fails, reading nothing whole, when it cannot tell where the file ends", async () => {
    const sent = whole({});
    await expect(
      readFileRange("unt_1", "/data/latest.log", { last: 256 * 1024 }),
    ).rejects.toMatchObject({ title: "Could not read part of this file." });
    await expect(
      readFileRange("unt_1", "/data/latest.log", { from: 0, to: 8192 }),
    ).rejects.toMatchObject({ title: "Could not read part of this file." });
    expect(sent.bytes).toBeLessThanOrEqual(4 * MiB);
  });
});
