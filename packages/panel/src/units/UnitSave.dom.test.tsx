import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { mountEdit } from "../projects/mounts.ts";
import { useSeeded, useUnitSave, type UnitSave } from "./UnitSave.tsx";

const json = (status: number, body: unknown, type = "application/json") =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": type } });

type Mount = Schemas["UnitMount"];

const unit = (
  revision: number,
  pidsLimit = 512,
  mounts: ReadonlyArray<Mount> = [],
): Schemas["Unit"] => ({
  id: "unt_1",
  projectId: "prj_1",
  name: "paper",
  kind: "game",
  recipeId: null,
  bridgeIp: "10.42.1.2",
  limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit },
  cpuPins: null,
  wantedState: "running",
  observedState: "running",
  runtime: {
    cause: null,
    haltedReason: null,
    runId: null,
    observedAt: null,
    startedAt: null,
    ready: false,
    readyAt: null,
    readinessProbe: null,
  },
  setup: null,
  config: {
    process: null,
    pinnedRecipeRevisionId: null,
    mounts: [...mounts],
    pendingRestart: false,
    pendingRestartReasons: [],
    restartNotes: [],
  },
  startsAfter: [],
  revision,
  createdAt: "2026-11-23T00:00:00Z",
});

const STALE = {
  type: "https://alloco.dev/problems/conflict",
  code: "stale_revision",
  detail: "unt_1 changed since revision 3",
};

/** The node: `PATCH` refused below `current`'s revision, `GET` answering with `current`. */
const node = (current: Schemas["Unit"]) => {
  const sent: Array<Schemas["UnitUpdate"]> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method === "GET") return json(200, { cursor: "c1", unit: current });
    const body: Schemas["UnitUpdate"] = await request.json();
    sent.push(body);
    return body.revision === current.revision
      ? json(200, { unit: { ...current, revision: current.revision + 1 }, operationId: null })
      : json(409, STALE, "application/problem+json");
  });
  return sent;
};

/** A limits form as the dialogs build one: its draft seeded from what the save is based on. */
const mount = async (first: Schemas["Unit"], onDone: () => void) => {
  const seen: {
    save?: UnitSave;
    limits?: Schemas["UnitLimits"];
    set?: (next: Schemas["UnitLimits"]) => void;
  } = {};
  function Probe({ shown }: { readonly shown: Schemas["Unit"] }) {
    const save = useUnitSave(shown, { restarts: false, onDone });
    const [limits, set] = useSeeded(save, (basis) => basis.limits);
    Object.assign(seen, { save, limits, set });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const client = createQueryClient({ retryDelay: 0 });
  const render = (shown: Schemas["Unit"]) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <Probe shown={shown} />
        </QueryClientProvider>,
      ),
    );
  await render(first);
  const read = () => {
    if (seen.save === undefined || seen.limits === undefined || seen.set === undefined) {
      throw new Error("not mounted");
    }
    return { save: seen.save, limits: seen.limits, set: seen.set };
  };
  return { read, render, unmount: () => act(async () => root.unmount()) };
};

describe("useUnitSave", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("never puts back what someone else saved meanwhile: a stale edit is rebased, then shown", async () => {
    // The dialog opened at revision 3 with 512 processes; someone else then saved 523.
    const sent = node(unit(4, 523));
    const onDone = vi.fn();
    const probe = await mount(unit(3, 512), onDone);
    // The live stream refreshed the server while the dialog was open: the edit still started at 3.
    await probe.render(unit(4, 523));
    await act(async () => probe.read().set({ ...probe.read().limits, cpuMillis: 2000 }));
    await act(async () => probe.read().save.run({ limits: probe.read().limits }, false));
    expect(sent.map((body) => body.revision)).toEqual([3]);
    // Nothing saved yet: the form now shows the CPU typed over the 523 saved meanwhile.
    expect(probe.read().save.outcome).toEqual({ kind: "rebased", both: [] });
    expect(probe.read().limits).toEqual({ cpuMillis: 2000, memoryMiB: 1024, pidsLimit: 523 });
    expect(onDone).not.toHaveBeenCalled();
    await act(async () => probe.read().save.run({ limits: probe.read().limits }, false));
    expect(sent.map((body) => [body.revision, body.limits])).toEqual([
      [3, { cpuMillis: 2000, memoryMiB: 1024, pidsLimit: 512 }],
      [4, { cpuMillis: 2000, memoryMiB: 1024, pidsLimit: 523 }],
    ]);
    expect(onDone).toHaveBeenCalledTimes(1);
    await probe.unmount();
  });

  it("never drops a volume someone else mounted meanwhile", async () => {
    const mounted = (volumeId: string, target: string): Mount => ({
      volumeId,
      volumeName: volumeId,
      target,
      readOnly: false,
    });
    const [a, b] = [mounted("vol_a", "/data"), mounted("vol_b", "/b")];
    // The dialog opened at revision 3 mounting A; someone else then mounted B.
    const sent = node(unit(4, 512, [a, b]));
    const probe = await mount(unit(3, 512, [a]), vi.fn());
    // The person mounts C, the edit built from what the save is based on, as the dialogs build it.
    const addC = () => {
      const { save } = probe.read();
      const edit = mountEdit({ id: "vol_c", name: "c" }, save.basis.config?.mounts ?? [], {
        target: "/c",
        readOnly: false,
      });
      return save.run({ mounts: edit.mounts }, false);
    };
    await act(addC);
    expect(probe.read().save.outcome).toEqual({ kind: "rebased", both: [] });
    await act(addC);
    expect(sent.map((body) => [body.revision, body.mounts?.map((one) => one.volumeId)])).toEqual([
      [3, ["vol_a", "vol_c"]],
      [4, ["vol_a", "vol_b", "vol_c"]],
    ]);
    await probe.unmount();
  });
});
