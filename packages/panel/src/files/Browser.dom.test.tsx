import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { json, press, setMobile, until } from "../test/dom.ts";
import { ADA } from "../test/fixtures.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { Toaster } from "../ui/Toaster.tsx";
import { Browser } from "./Browser.tsx";
import { Transfers } from "./Transfers.tsx";

const UNIT = "unt_01kbx6z1yq8wqz3y3m2v9n4t5a";
const WRITE: Capability = { state: "allowed", allowed: true, reason: null };

const world = (size: number, modifiedAt: string): Schemas["FileEntry"] => ({
  name: "level.dat",
  type: "file",
  size,
  modifiedAt,
  mode: "0644",
});

/** The node lists `/data` as `entry` says at the time, and records every upload it is asked to start. */
const node = () => {
  const state = {
    entry: world(1024, "2026-12-15T10:00:00.000Z"),
    uploads: 0,
  };
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === `/v1/units/${UNIT}/files`) {
      return json({ path: "/data", entries: [state.entry], truncated: false });
    }
    if (path === `/v1/units/${UNIT}/uploads`) {
      state.uploads += 1;
      return json({ title: "Service unavailable", status: 503 }, 503);
    }
    return json({});
  });
  return state;
};

const mount = async () => {
  setMobile(false);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <MeContext value={ADA}>
          <TooltipProvider>
            <Transfers
              unit={UNIT}
              mounts={[{ target: "/data", volumeId: "vol_1", readOnly: false }]}
              write={WRITE}
              shown="/data"
            >
              <Browser
                unit={UNIT}
                root="/data"
                path="/data"
                write={WRITE}
                dotted={false}
                kept={[]}
                managed={[]}
                onDotted={() => undefined}
                onNavigate={() => undefined}
                onOpenFile={() => undefined}
              />
            </Transfers>
            <Toaster />
          </TooltipProvider>
        </MeContext>
      </QueryClientProvider>,
    ),
  );
  return { unmount: () => act(async () => root.unmount()) };
};

const pick = async (file: File) => {
  const input = document.body.querySelector<HTMLInputElement>("input[type=file]");
  if (input === null) throw new Error("no file picker");
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
};

const dialog = () =>
  document.body.querySelector("[role=alertdialog], [role=dialog]:not(.toast-root)");

const replace = async () => {
  const button = [...(dialog()?.querySelectorAll("button") ?? [])].find(
    (each) => each.textContent?.trim() === "Replace",
  );
  await act(async () => button?.click());
};

describe("uploading over a file", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("asks again, without uploading, when the file changed after the person was asked", async () => {
    // R3-07: Replace overwrites whatever is there, so it must still be what the person saw.
    const wire = node();
    const browser = await mount();
    await until(() => expect(document.body.textContent).toContain("level.dat"));
    await pick(new File(["new world"], "level.dat"));
    await until(() => expect(dialog()?.textContent).toContain("1 KiB"));

    wire.entry = world(2048, "2026-12-15T11:00:00.000Z");
    await replace();
    await until(() => expect(dialog()?.textContent).toContain("2 KiB"));
    expect(wire.uploads).toBe(0);

    await replace();
    await until(() => expect(wire.uploads).toBe(1));
    await browser.unmount();
  });
});

describe("deleting a selection", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  const checkbox = (name: string) => document.body.querySelector(`[aria-label="Select ${name}"]`);
  const button = (text: string) =>
    [...(dialog()?.querySelectorAll("button") ?? [])].find(
      (each) => each.textContent?.trim() === text,
    );

  /** Holds `names` in `/data`, refusing to delete those `refusal` answers for. */
  const holding = (
    names: ReadonlyArray<string>,
    refusal: (path: string) => Response | null,
    typeOf: (name: string) => Schemas["FileEntryType"] = () => "file",
  ) => {
    const left = new Set(names);
    const asked: Array<string> = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      const { pathname } = new URL(request.url);
      if (pathname === `/v1/units/${UNIT}/files`) {
        const entries = [...left].map((name) => ({
          ...world(1, "2026-12-15T10:00:00.000Z"),
          name,
          type: typeOf(name),
        }));
        return json({ path: "/data", entries, truncated: false });
      }
      if (pathname === `/v1/units/${UNIT}/files/delete`) {
        const { path }: { readonly path: string } = await request.json();
        asked.push(path);
        const refused = refusal(path);
        if (refused !== null) return refused;
        left.delete(path.slice("/data/".length));
        return json({ operationId: "op" }, 202);
      }
      if (pathname.startsWith("/v1/operations/")) {
        return json({ operation: { state: "done", finishedAt: "2026-12-15T10:00:00.000Z" } });
      }
      return json({});
    });
    return asked;
  };

  const deleteAll = async () => {
    await until(() => expect(checkbox("a")).not.toBeNull());
    await press(checkbox("all"));
    await press(document.body.querySelector('[aria-label="Delete selected"]'));
    await press(button("Delete"));
  };

  it("deletes the rest when one is refused, then retries only that one", async () => {
    let locked = true;
    const asked = holding(["a", "b", "c"], (path) =>
      locked && path === "/data/b" ? json({ title: "In use", status: 409 }, 409) : null,
    );
    const browser = await mount();
    await deleteAll();
    await until(() => expect(dialog()?.textContent).toContain("1 item could not be deleted"));
    expect(asked).toEqual(["/data/a", "/data/b", "/data/c"]);
    await until(() => expect(checkbox("a")).toBeNull());
    expect(checkbox("b")?.getAttribute("aria-checked")).toBe("true");

    locked = false;
    await press(button("Try again"));
    await until(() => expect(dialog()).toBeNull());
    expect(asked.slice(3)).toEqual(["/data/b"]);
    await browser.unmount();
  });

  it("asks again before deleting a folder that took a picked file's name", async () => {
    let type: Schemas["FileEntryType"] = "file";
    const asked = holding(
      ["a", "b"],
      () => null,
      (name) => (name === "b" ? type : "file"),
    );
    const browser = await mount();
    await until(() => expect(checkbox("a")).not.toBeNull());
    type = "directory";
    await deleteAll();
    await until(() => expect(dialog()?.textContent).toContain("changed type"));
    expect(dialog()?.textContent).toContain("b/");
    expect(asked).toEqual([]);

    await press(button("Delete"));
    await until(() => expect(asked).toEqual(["/data/a", "/data/b"]));
    await until(() => expect(dialog()).toBeNull());
    await browser.unmount();
  });

  it("counts a path that is already gone as deleted", async () => {
    const asked = holding(["a", "b"], (path) =>
      path === "/data/a"
        ? json(
            {
              type: "https://alloco.dev/problems/not-found",
              title: "Resource not found",
              status: 404,
              id: path,
            },
            404,
          )
        : null,
    );
    const browser = await mount();
    await deleteAll();
    await until(() => expect(dialog()).toBeNull());
    expect(asked).toEqual(["/data/a", "/data/b"]);
    await browser.unmount();
  });

  it.each([
    ["the node is away", { title: "Unavailable", status: 503 }],
    [
      "the volume is busy",
      {
        type: "https://alloco.dev/problems/busy",
        title: "Resource busy",
        status: 409,
        locks: ["volume:world"],
      },
    ],
    [
      "the server is gone",
      {
        type: "https://alloco.dev/problems/not-found",
        title: "Resource not found",
        status: 404,
        id: UNIT,
      },
    ],
  ])("stops when %s, as every path would meet it", async (_why, problem) => {
    const asked = holding(["a", "b", "c"], () => json(problem, problem.status));
    const browser = await mount();
    await deleteAll();
    await until(() => expect(dialog()?.textContent).toContain("3 items could not be deleted"));
    expect(asked).toEqual(["/data/a"]);
    await browser.unmount();
  });
});

describe("moving a selection", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  /** `/data` holds `old/` and `names`; a name in `taken` is refused, as the node never replaces. */
  const holding = (names: ReadonlyArray<string>, taken: ReadonlyArray<string>) => {
    const asked: Array<{ readonly from: string; readonly to: string }> = [];
    const entry = (name: string, type: Schemas["FileEntryType"]) => ({
      ...world(1, "2026-12-15T10:00:00.000Z"),
      name,
      type,
    });
    vi.stubGlobal("fetch", async (request: Request) => {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === `/v1/units/${UNIT}/files`) {
        const path = searchParams.get("path") ?? "";
        const entries =
          path === "/data"
            ? [entry("old", "directory"), ...names.map((name) => entry(name, "file"))]
            : [];
        return json({ path, entries, truncated: false });
      }
      if (pathname === `/v1/units/${UNIT}/files/rename`) {
        const rename: { readonly from: string; readonly to: string } = await request.json();
        asked.push(rename);
        return taken.some((name) => rename.to === `/data/old/${name}`)
          ? json(
              {
                type: "https://alloco.dev/problems/conflict",
                title: "Conflict",
                status: 409,
                code: "already_exists",
              },
              409,
            )
          : json({ operationId: "op" }, 202);
      }
      if (pathname.startsWith("/v1/operations/")) {
        return json({ operation: { state: "done", finishedAt: "2026-12-15T10:00:00.000Z" } });
      }
      return json({});
    });
    return asked;
  };

  const named = (name: string) => document.body.querySelector(`[aria-label="${name}"]`);
  const button = (text: string) =>
    [...document.body.querySelectorAll("button")].find((each) => each.textContent?.trim() === text);

  it("moves past a name already taken, and undoes only what moved", async () => {
    const asked = holding(["a", "b", "c"], ["b"]);
    const browser = await mount();
    await until(() => expect(named("Select a")).not.toBeNull());
    for (const name of ["a", "b", "c"]) await press(named(`Select ${name}`));
    await press(named("Move selected"));
    expect(button("Move here")?.disabled).toBe(true);
    await until(() => expect(dialog()?.textContent).toContain("old"));
    await press(
      [...(dialog()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "old"),
    );
    await until(() => expect(button("Move here")?.disabled).toBe(false));
    await press(button("Move here"));

    await until(() => expect(document.body.textContent).toContain("Moved 2 items to /data/old"));
    expect(document.body.textContent).toContain("b: the destination already has an item");
    expect(asked.map((move) => move.from)).toEqual(["/data/a", "/data/b", "/data/c"]);

    await press(button("Undo"));
    await until(() => expect(document.body.textContent).toContain("Moved 2 items back"));
    expect(asked.slice(3)).toEqual([
      { from: "/data/old/a", to: "/data/a" },
      { from: "/data/old/c", to: "/data/c" },
    ]);
    await browser.unmount();
  });
});
