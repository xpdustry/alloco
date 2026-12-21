import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { answerChecks, until } from "../test/dom.ts";
import { ADA } from "../test/fixtures.ts";
import type { MenuEntry } from "../ui/Menu.tsx";
import { useManagedFilesSetting } from "./ManagedFilesSetting.tsx";

const VOLUME: Schemas["Volume"] = {
  id: "vol_01m83gn9e8ef7bz15dxksj99sv",
  projectId: "prj_01m83gn9e8ef7bz15dxksj99sv",
  name: "world",
  capBytes: 64 * 1024 * 1024,
  ownerUid: 1000,
  ownerGid: 1000,
  shareGroupGid: null,
  backupPolicyId: null,
  includeManagedFiles: false,
  allocation: null,
  mounters: [],
  revision: 1,
  createdAt: "2026-12-07T12:00:00.000Z",
};

/** The toggle's menu entry for `volume`, where the node allows only `allowed` actions. */
const entryOf = async (volume: Schemas["Volume"], allowed: ReadonlyArray<string>) => {
  vi.stubGlobal("fetch", (request: Request) =>
    answerChecks(request, (check) => allowed.includes(check.action), "Not allowed."),
  );
  const seen: { entry?: MenuEntry } = {};
  function Probe() {
    seen.entry = useManagedFilesSetting(volume).entry;
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <MeContext value={ADA}>
          <Probe />
        </MeContext>
      </QueryClientProvider>,
    ),
  );
  // Every check answered: the gate is no longer "checking".
  await until(() => expect(seen.entry?.reason).not.toBe("Checking permissions…"));
  return { entry: () => seen.entry, unmount: () => act(async () => root.unmount()) };
};

describe("the managed files toggle", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("stays off for whoever may edit the policy but not reveal the project's secrets", async () => {
    const toggle = await entryOf(VOLUME, ["volume.setBackupPolicy", "config.write"]);
    expect(toggle.entry()).toMatchObject({ disabled: true, reason: "Not allowed." });
    await toggle.unmount();
  });

  it("turns on for whoever may do both, and off again with the policy alone", async () => {
    const both = await entryOf(VOLUME, ["volume.setBackupPolicy", "secret.reveal"]);
    expect(both.entry()?.disabled).toBe(false);
    await both.unmount();
    const on = await entryOf({ ...VOLUME, includeManagedFiles: true }, ["volume.setBackupPolicy"]);
    expect(on.entry()?.disabled).toBe(false);
    await on.unmount();
  });
});
