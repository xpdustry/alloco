import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { rooted, unmountRoots } from "../test/dom.ts";
import { ADA } from "../test/fixtures.ts";
import { Transfers } from "./Transfers.tsx";
import type { Child } from "./tree.ts";
import { Tree } from "./Tree.tsx";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": status === 200 ? "application/json" : "application/problem+json" },
  });

const folder = (name: string): Child => ({ name, folder: true });
const file = (name: string): Child => ({ name, folder: false });

type Answer = ReadonlyArray<Child> | "fail" | "hold";

/** The node's listings by path, every listing it was asked for, and held answers to release. */
const node = (answers: Record<string, Answer>) => {
  const asked: Array<string> = [];
  const held: Array<() => void> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).searchParams.get("path") ?? "";
    asked.push(path);
    const answer = answers[path] ?? "hold";
    if (answer === "hold")
      return new Promise<Response>((resolve) => held.push(() => resolve(json({}, 500))));
    if (answer === "fail") return json({ type: "about:blank", title: "Boom", status: 500 }, 500);
    return json({
      path,
      truncated: false,
      entries: answer.map((child) => ({
        name: child.name,
        type: child.folder ? "directory" : "file",
        size: 0,
        modifiedAt: "2026-12-09T00:00:00Z",
        mode: "0644",
      })),
    });
  });
  return { answers, asked, held };
};

const render = async (open: ReadonlyArray<string>) => {
  const client = createQueryClient({ retryDelay: 0 });
  const onShowDotted = vi.fn();
  const onSelect = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () =>
    rooted(host).render(
      <QueryClientProvider client={client}>
        <MeContext value={ADA}>
          <Transfers
            unit="unt_1"
            mounts={[{ target: "/data", volumeId: "vol_1", readOnly: false }]}
            write={{ state: "allowed", allowed: true, reason: null }}
            shown="/data"
          >
            <Tree
              unit="unt_1"
              mounts={[{ volumeId: "vol_1", volumeName: "data", target: "/data", readOnly: false }]}
              usage={false}
              open={new Set(open)}
              view={{ extra: [], keep: null, dotted: false }}
              notables={new Map()}
              selected={null}
              needle=""
              onToggle={() => {}}
              onSelect={onSelect}
              onShowDotted={onShowDotted}
            />
          </Transfers>
        </MeContext>
      </QueryClientProvider>,
    ),
  );
  const settle = () => act(async () => vi.advanceTimersByTimeAsync(0));
  await settle();
  const row = (path: string) => {
    const found = [...host.querySelectorAll<HTMLElement>("[data-path]")].find(
      (each) => each.dataset["path"] === path,
    );
    if (found === undefined) throw new Error(`no row ${path}`);
    return found;
  };
  return { host, row, settle, onShowDotted, onSelect };
};

const hover = (element: HTMLElement) =>
  act(async () => {
    element.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
  });

const leave = (element: HTMLElement) =>
  act(async () => {
    element.dispatchEvent(
      new PointerEvent("pointerout", {
        bubbles: true,
        pointerType: "mouse",
        relatedTarget: document.body,
      }),
    );
  });

const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

describe("Tree", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await unmountRoots();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("marks a folder still loading busy without adding a Loading row", async () => {
    node({});
    const { host, row } = await render(["/data"]);
    expect(host.textContent).not.toContain("Loading");
    expect(host.querySelectorAll('[role="treeitem"]')).toHaveLength(1);
    expect(row("/data").getAttribute("aria-busy")).toBe("true");
    expect(row("/data").querySelector('[data-slot="busy"]')).not.toBeNull();
    expect(row("/data").querySelector('[role="status"]')).toBeNull();
  });

  it("says empty, or how many dotfiles it hides, on the folder's own row", async () => {
    node({
      "/data": [folder("items"), folder("liquids")],
      "/data/items": [],
      "/data/liquids": [file(".gitkeep")],
    });
    const { row, onShowDotted, onSelect } = await render(["/data", "/data/items", "/data/liquids"]);
    expect(row("/data/items").textContent).toContain("empty");
    expect(row("/data/items").getAttribute("aria-label")).toBe("items, empty");
    expect(row("/data/items").hasAttribute("aria-busy")).toBe(false);
    expect(row("/data/liquids").getAttribute("aria-label")).toBe("liquids, 1 hidden");
    const reveal = [...row("/data/liquids").querySelectorAll("button")].find(
      (button) => button.textContent === "1 hidden",
    );
    await act(async () => reveal?.click());
    expect(onShowDotted).toHaveBeenCalledOnce();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("keeps the failed row while a retry runs, spinning its icon", async () => {
    const { answers } = node({ "/data": [folder("weather")], "/data/weather": "fail" });
    const { row, host } = await render(["/data", "/data/weather"]);
    await wait(100);
    const failed = row("/data/weather\n");
    expect(failed.dataset["status"]).toBe("failed");
    const icon = () => failed.querySelector(".lucide-rotate-cw");
    expect(icon()?.classList.contains("animate-spin")).toBe(false);
    answers["/data/weather"] = "hold";
    await act(async () => failed.click());
    expect(host.querySelector('[data-status="failed"]')).toBe(failed);
    expect(failed.getAttribute("aria-busy")).toBe("true");
    expect(icon()?.classList.contains("animate-spin")).toBe(true);
    expect(row("/data/weather").hasAttribute("aria-busy")).toBe(false);
  });

  it("prefetches a closed folder after 80ms of mouse hover, not when the pointer passes by", async () => {
    const { asked } = node({ "/data": [folder("items"), folder("units")], "/data/items": [] });
    const { row } = await render(["/data"]);
    await hover(row("/data/units"));
    await wait(50);
    await leave(row("/data/units"));
    await wait(100);
    expect(asked).not.toContain("/data/units");
    await hover(row("/data/items"));
    await wait(80);
    expect(asked.filter((path) => path === "/data/items")).toHaveLength(1);
    await leave(row("/data/items"));
    await hover(row("/data/items"));
    await wait(80);
    expect(asked.filter((path) => path === "/data/items")).toHaveLength(1);
  });

  it("prefetches on keyboard focus only once focus rests for 80ms", async () => {
    const { asked } = node({ "/data": [folder("items"), folder("units")], "/data/units": [] });
    const { row } = await render(["/data"]);
    await act(async () => row("/data/items").focus());
    await wait(40);
    await act(async () => row("/data/units").focus());
    await wait(80);
    expect(asked).not.toContain("/data/items");
    expect(asked).toContain("/data/units");
  });

  it("stays silent and does not retry when a hovered folder fails", async () => {
    const { asked } = node({ "/data": [folder("weather")], "/data/weather": "fail" });
    const { row, host } = await render(["/data"]);
    await hover(row("/data/weather"));
    await wait(80);
    await wait(5000);
    expect(asked.filter((path) => path === "/data/weather")).toHaveLength(1);
    expect(host.querySelector('[data-status="failed"]')).toBeNull();
  });
});
