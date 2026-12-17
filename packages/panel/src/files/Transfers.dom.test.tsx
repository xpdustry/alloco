import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { meQuery } from "../api/auth.ts";
import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { json, press, rooted, setMobile, unmountRoots, until } from "../test/dom.ts";
import { ADA } from "../test/fixtures.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { Toaster } from "../ui/Toaster.tsx";
import { Browser } from "./Browser.tsx";
import { Transfers, TransferStatus, useDragSource } from "./Transfers.tsx";
import { parentOf } from "./workspace.ts";

const UNIT = "unt_01kbx6z1yq8wqz3y3m2v9n4t5a";
const WRITE: Capability = { state: "allowed", allowed: true, reason: null };
const DONE = { operation: { state: "done", finishedAt: "2026-12-15T10:00:00.000Z" } };

const CONFLICT = "https://alloco.dev/problems/conflict";

type Move = { readonly from: string; readonly to: string };

/** Every folder holds `old/`, `a` and `b`. Moves are answered at once, or by `release` once held. */
const node = () => {
  const state = {
    moves: new Array<Move>(),
    uploads: new Array<string>(),
    cancels: 0,
    held: false,
    release: () => {},
    ends: (_answer: Response) => {},
    accepts: () => json({ operationId: "zip" }, 202),
  };
  const entry = (name: string, type: Schemas["FileEntryType"]) => ({
    name,
    type,
    size: 1,
    modifiedAt: "2026-12-15T10:00:00.000Z",
    mode: "0644",
  });
  vi.stubGlobal("fetch", async (request: Request) => {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === `/v1/units/${UNIT}/files`) {
      const path = searchParams.get("path") ?? "";
      if (path === "/data/old/old") return json({ title: "Gone", status: 404 }, 404);
      return json({
        path,
        entries: [entry("old", "directory"), entry("a", "file"), entry("b", "file")],
        truncated: false,
      });
    }
    if (pathname === `/v1/units/${UNIT}/files/rename`) {
      const move: Move = await request.json();
      state.moves.push(move);
      const answer = () => json({ operationId: "op" }, 202);
      if (!state.held) return answer();
      return new Promise<Response>((resolve) => {
        state.release = () => resolve(answer());
      });
    }
    if (pathname === `/v1/units/${UNIT}/uploads`) {
      const upload: { readonly path: string } = await request.json();
      state.uploads.push(upload.path);
      return new Promise<Response>(() => {});
    }
    if (pathname === `/v1/units/${UNIT}/files/compress`) return state.accepts();
    if (pathname === "/v1/operations/zip/cancel") {
      state.cancels += 1;
      return state.cancels < 3
        ? json({ type: CONFLICT, title: "No", status: 409, code: "operation_not_stoppable" }, 409)
        : json(DONE.operation);
    }
    if (pathname === "/v1/operations/zip") {
      return new Promise<Response>((resolve) => {
        state.ends = (answer) => resolve(answer);
      });
    }
    return json(pathname.startsWith("/v1/operations/") ? DONE : {});
  });
  return state;
};

/** A row of the tree, reduced to what it drags. */
function Source({ path }: { readonly path: string }) {
  const { source } = useDragSource(path, () => [path]);
  return <div data-source={path} {...source} />;
}

/** The tab with `shown` open, the listing of its folder, and something to drag from elsewhere. */
const mount = async () => {
  setMobile(false);
  const root = rooted(document.body.appendChild(document.createElement("div")));
  const client = createQueryClient({ retryDelay: 0 });
  const show = (
    shown: string,
    folder = shown,
    source: string | null = "/data/old/a",
    me: Schemas["Me"] = ADA,
  ) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <MeContext value={me}>
            <TooltipProvider>
              <Transfers
                unit={UNIT}
                mounts={[{ target: "/data", volumeId: "vol_1", readOnly: false }]}
                write={WRITE}
                shown={shown}
              >
                {source === null ? null : <Source path={source} />}
                <TransferStatus />
                <Browser
                  unit={UNIT}
                  root="/data"
                  path={folder}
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
  await show("/data");
  await until(() => expect(named("Select a")).not.toBeNull());
  return { show, client };
};

const named = (label: string) => document.body.querySelector(`[aria-label="${label}"]`);
const rowOf = (name: string) => named(`Select ${name}`)?.closest("tr");
const button = (text: string) =>
  [...document.body.querySelectorAll("button")].find((each) => each.textContent?.trim() === text);

const transferOf = (files: ReadonlyArray<File> = []) => {
  const types = new Set(files.length > 0 ? ["Files"] : []);
  return {
    types: { includes: (type: string) => types.has(type) },
    items: files.map((file) => ({
      kind: "file",
      getAsFile: () => file,
      webkitGetAsEntry: () => null,
    })),
    setData: (type: string) => types.add(type),
    setDragImage: () => {},
  };
};

const fire = (
  target: Element | null | undefined,
  type: string,
  dataTransfer: ReturnType<typeof transferOf>,
) =>
  act(async () => {
    if (!target) throw new Error(`nothing to ${type}`);
    const event = new Event(type, { bubbles: true, cancelable: true });
    target.dispatchEvent(Object.assign(event, { dataTransfer }));
  });

const dragTo = async (target: Element | null | undefined) => {
  const source = document.body.querySelector("[data-source]");
  const data = transferOf();
  await fire(source, "dragstart", data);
  await fire(target, "dragover", data);
  await fire(target, "drop", data);
};

const openPicker = async () => {
  await press(named("Select a"));
  await press(named("Move selected"));
  await until(() => expect(document.body.querySelector("[role=dialog] button")).not.toBeNull());
};

const enterOld = async () => {
  const folders = document.body.querySelector('[aria-label^="Folders in"]');
  const old = [...(folders?.querySelectorAll("button") ?? [])].find(
    (each) => each.textContent === "old",
  );
  await press(old);
};

describe("moving", () => {
  afterEach(async () => {
    await unmountRoots();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("leaves a file where it is when dropped on its own folder, inside another one's listing", async () => {
    const wire = node();
    await mount();
    await dragTo(rowOf("old"));
    expect(wire.moves).toEqual([]);
    await dragTo(rowOf("a"));
    expect(wire.moves).toEqual([{ from: "/data/old/a", to: "/data/a" }]);
  });

  it("keeps the picker on the folder it was opened in", async () => {
    const wire = node();
    const tab = await mount();
    await openPicker();
    await tab.show("/data/other");
    await enterOld();
    await until(() => expect(button("Move here")?.disabled).toBe(false));
    await press(button("Move here"));
    await until(() => expect(wire.moves).toEqual([{ from: "/data/a", to: "/data/old/a" }]));
  });

  it("does not move into a folder the picker could not list", async () => {
    node();
    await mount();
    await openPicker();
    await enterOld();
    await until(() => expect(button("Move here")?.disabled).toBe(false));
    await enterOld();
    await until(() => expect(document.body.textContent).toContain("/data/old/old"));
    expect(button("Move here")?.disabled).toBe(true);
  });

  it("passes over a file opened while the batch runs, and keeps Undo off an open one", async () => {
    const wire = node();
    const tab = await mount();
    await press(named("Select a"));
    await press(named("Select b"));
    await press(named("Move selected"));
    await enterOld();
    wire.held = true;
    await until(() => expect(button("Move here")?.disabled).toBe(false));
    await press(button("Move here"));
    await until(() => expect(wire.moves).toHaveLength(1));
    await tab.show("/data/b", parentOf("/data/b"));
    await act(async () => wire.release());
    await until(() => expect(document.body.textContent).toContain("b: it is open here"));
    expect(wire.moves).toEqual([{ from: "/data/a", to: "/data/old/a" }]);

    await tab.show("/data/old/a", "/data/old");
    await press(button("Undo"));
    await until(() => expect(document.body.textContent).toContain("Close a before moving it"));
    expect(wire.moves).toHaveLength(1);
  });

  it("takes no move while an upload runs", async () => {
    const wire = node();
    await mount();
    const file = transferOf([new File(["new"], "c")]);
    await fire(rowOf("old"), "drop", file);
    await until(() => expect(wire.uploads).toEqual(["/data/old/c"]));
    await dragTo(rowOf("a"));
    expect(wire.moves).toEqual([]);
  });

  it("ignores files dropped on a dialog over the listing", async () => {
    const wire = node();
    await mount();
    await openPicker();
    const file = transferOf([new File(["new"], "c")]);
    await fire(document.body.querySelector("[role=dialog]"), "drop", file);
    expect(wire.uploads).toEqual([]);
  });

  it("forgets a drag whose row left the page", async () => {
    const wire = node();
    const tab = await mount();
    const data = transferOf();
    await fire(document.body.querySelector("[data-source]"), "dragstart", data);
    await tab.show("/data", "/data", null);
    await fire(rowOf("a"), "drop", data);
    expect(wire.moves).toEqual([]);
  });

  const compress = async () => {
    for (const row of ["a", "b"]) await press(named(`Select ${row}`));
    await press(named("Compress selected"));
    await act(async () => document.body.querySelector("form")?.requestSubmit());
    await until(() => expect(document.body.querySelector("[role=progressbar]")).not.toBeNull());
  };
  const text = () => document.body.textContent;
  const ended = (
    state: string,
    finishedAt: string | null = "2026-12-15T10:00:00.000Z",
    code: string | null = null,
  ) =>
    json({
      operation: {
        id: "zip",
        state,
        finishedAt,
        error: "why",
        problem:
          code === null
            ? null
            : { type: CONFLICT, title: "Ended", status: 409, code, detail: "why" },
        steps: [],
      },
    });

  it("says nothing of a compression to who signs in next", async () => {
    const state = node();
    const { show, client } = await mount();
    client.setQueryData(meQuery.queryKey, ADA);
    await compress();
    const next = { ...ADA, person: { ...ADA.person, id: "usr_next" } };
    client.setQueryData(meQuery.queryKey, next);
    await show("/data", "/data", null, next);
    await act(async () => state.ends(ended("done")));
    await until(() => expect(document.body.querySelector("[role=progressbar]")).toBeNull());
    expect(text()).not.toContain("Created");
  });

  it("claims neither success nor failure of a compression it cannot follow, or that waits on a person", async () => {
    const state = node();
    await mount();
    await compress();
    await act(async () => state.ends(json({ title: "Broken", status: 500 }, 500)));
    await until(() => expect(text()).toContain("Could not confirm data.zip was created"));
    for (const row of ["a", "b"]) await press(named(`Select ${row}`));
    await compress();
    await act(async () => state.ends(ended("needs_attention", null)));
    await until(() => expect(text()).toContain("data.zip needs attention"));
    expect(text()).not.toContain("Could not create");
  });

  it("knows a compression the node refused from one whose answer was lost", async () => {
    const state = node();
    await mount();
    const start = async () => {
      await press(named("Compress selected"));
      await act(async () => document.body.querySelector("form")?.requestSubmit());
    };
    // Both stay selected for the second attempt.
    for (const row of ["a", "b"]) await press(named(`Select ${row}`));
    state.accepts = () => new Response("Bad gateway", { status: 502 });
    await start();
    await until(() => expect(text()).toContain("Could not confirm data.zip was created"));
    expect(text()).not.toContain("Could not create");
    const type = "https://alloco.dev/problems/unavailable";
    state.accepts = () => json({ type, title: "Unavailable", status: 503, service: "engine" }, 503);
    await start();
    await until(() => expect(text()).toContain("Could not create data.zip"));
  });

  it("keeps asking to cancel a compression that is about to start, and says how it ended", async () => {
    const state = node();
    await mount();
    await compress();
    await press(button("Cancel"));
    await until(() => expect(state.cancels).toBe(3));
    expect(text()).toContain("Cancelling data.zip");
    expect(text()).not.toContain("Could not cancel");
    await act(async () => state.ends(ended("failed", undefined, "compression_stopped")));
    await until(() => expect(text()).toContain("Cancelled data.zip"));
  });

  it("does not say a compression failed when its worker could not tell", async () => {
    const state = node();
    await mount();
    await compress();
    await act(async () => state.ends(ended("failed", undefined, "compression_unconfirmed")));
    await until(() => expect(text()).toContain("Could not confirm data.zip was created"));
    expect(text()).not.toContain("Could not create");
  });
});
