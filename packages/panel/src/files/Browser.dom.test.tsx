import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { json, setMobile, until } from "../test/dom.ts";
import { ADA } from "../test/fixtures.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { Browser } from "./Browser.tsx";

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

const dialog = () => document.body.querySelector("[role=alertdialog], [role=dialog]");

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
