import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { blockedByModes, downloadFile, fileContentQuery, replacedEntries } from "./files.ts";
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
    const blob = await downloadFile("unt_1", "/data/new.txt");
    expect(blob.size).toBe(0);
  });
});
