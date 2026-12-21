import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { answerChecks, json } from "../test/dom.ts";
import { UpdatesCard } from "./UpdatesCard.tsx";

type Status = Schemas["SystemUpdateStatus"];

const RELEASE: Schemas["SystemRelease"] = {
  version: "1.1.0",
  allocoImage: `ghcr.io/xpdustry/alloco@sha256:${"a".repeat(64)}`,
  gatewayImage: null,
  builderImage: null,
  checkedAt: "2026-12-07T12:00:00.000Z",
  upToDate: false,
};

const IDLE: Status = {
  version: "1.0.0",
  supported: true,
  unsupportedReason: null,
  inProgress: false,
  needsRecovery: false,
  record: null,
  available: null,
};

/** A node answering the update routes from `state`, which a test moves along. */
const node = (state: { status: Status; offline?: boolean }) => {
  const calls: Array<string> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    calls.push(`${request.method} ${path}`);
    if (path === "/v1/checks") {
      return answerChecks(request, () => true);
    }
    if (state.offline && request.method === "GET") throw new Error("Offline");
    if (path === "/v1/readyz") {
      return json({ status: "ready", version: "1.0.0", buildId: "b", checks: [], observedAt: "" });
    }
    if (path === "/v1/system/update/check") {
      state.status = { ...state.status, available: RELEASE };
      return json(state.status);
    }
    if (path === "/v1/system/update" && request.method === "POST") {
      expect(await request.json()).toEqual({ allocoImage: RELEASE.allocoImage });
      state.status = {
        ...state.status,
        inProgress: true,
        needsRecovery: false,
        record: {
          updateId: "u1",
          kind: "update",
          stage: "running",
          targetVersion: RELEASE.version,
          failure: null,
          updatedAt: "2026-12-07T12:01:00.000Z",
        },
      };
      return json({ updateId: "u1", targetVersion: RELEASE.version, containerId: "c1" }, 202);
    }
    return json(state.status);
  });
  return calls;
};

const shown = () => document.body.textContent ?? "";

const button = (name: string | RegExp) => {
  const found = [...document.body.querySelectorAll("button")].find((each) =>
    typeof name === "string"
      ? each.textContent?.trim() === name
      : name.test(each.textContent ?? ""),
  );
  if (found === undefined) throw new Error(`no button ${String(name)} in: ${shown()}`);
  return found;
};

const hasButton = (name: string) =>
  [...document.body.querySelectorAll("button")].some((each) => each.textContent?.trim() === name);

/** Moves fake time on 100 ms at a time, the progress poll's 2 seconds included, until `seen` holds. */
const until = async (seen: () => boolean, steps = 60) => {
  for (let step = 0; !seen(); step++) {
    if (step === steps) throw new Error(`never happened; the card shows: ${shown()}`);
    await act(() => vi.advanceTimersByTimeAsync(100));
  }
};

const mount = async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = createQueryClient({ retryDelay: 0 });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <UpdatesCard />
      </QueryClientProvider>,
    ),
  );
  return root;
};

describe("UpdatesCard", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12, 1) });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("checks, confirms, and follows an update until its record says done", async () => {
    const state = { status: IDLE };
    const calls = node(state);
    const root = await mount();
    await until(() => shown().includes("Not checked yet"));
    expect(shown()).toContain("Running version1.0.0");
    expect(hasButton("Update to 1.1.0")).toBe(false);

    await act(async () => button("Check for updates").click());
    await until(() => hasButton("Update to 1.1.0"));
    expect(shown()).toContain("Update available");

    await act(async () => button("Update to 1.1.0").click());
    await until(() => shown().includes("Update alloco to 1.1.0?"));
    expect(shown()).toContain("15 to 60 seconds");
    const confirms = [...document.body.querySelectorAll("button")].filter(
      (each) => each.textContent?.trim() === "Update to 1.1.0",
    );
    await act(async () => confirms.at(-1)?.click());
    await until(() => !shown().includes("Update alloco to 1.1.0?"));
    const status = () => document.body.querySelector('[role="status"]')?.textContent ?? "";
    await until(() => status().includes("The panel reconnects"));
    expect(button("Check for updates").disabled).toBe(true);
    expect(hasButton("Update to 1.1.0")).toBe(false);

    state.status = {
      ...state.status,
      inProgress: false,
      record: state.status.record && { ...state.status.record, stage: "done" },
    };
    await until(() => status().includes("Updated to 1.1.0."));
    await until(() => !button("Check for updates").disabled);
    expect(calls).toContain("POST /v1/system/update");
    expect(calls).toContain("GET /v1/readyz");
    await act(async () => root.unmount());
  });

  it("keeps timeout guidance over a stale idle status until the node returns", async () => {
    const state: { status: Status; offline: boolean } = {
      status: { ...IDLE, available: RELEASE },
      offline: false,
    };
    node(state);
    const root = await mount();
    await until(() => hasButton("Update to 1.1.0"));
    await act(async () => button("Update to 1.1.0").click());
    await until(() => shown().includes("Update alloco to 1.1.0?"));
    state.offline = true;
    await act(async () =>
      [...document.querySelectorAll("button")]
        .findLast((each) => each.textContent?.trim() === "Update to 1.1.0")
        ?.click(),
    );
    await until(() => shown().includes("The panel reconnects"));
    vi.setSystemTime(Date.now() + 181_000);
    await until(() => shown().includes("more than 3 minutes"));
    expect(shown()).toContain("docker start alloco-updater");
    expect(hasButton("Update to 1.1.0")).toBe(false);
    state.status = {
      ...state.status,
      inProgress: false,
      version: RELEASE.version,
      available: null,
      record: state.status.record && { ...state.status.record, stage: "done" },
    };
    state.offline = false;
    await until(() => !shown().includes("more than 3 minutes"), 330);
    expect(shown()).toContain("Updated");
    await act(async () => root.unmount());
  });

  it("says why a node cannot update itself, and offers no update", async () => {
    const reason =
      "This node was not installed with install.sh (no launch.json), so it cannot update itself.";
    node({ status: { ...IDLE, supported: false, unsupportedReason: reason, available: RELEASE } });
    const root = await mount();
    await until(() => shown().includes("Updating from the panel is off"));
    expect(shown()).toContain(reason);
    expect(shown()).toContain("Update available");
    expect(hasButton("Update to 1.1.0")).toBe(false);
    expect(button("Check for updates").disabled).toBe(false);
    await act(async () => root.unmount());
  });

  it("shows recovery guidance when an earlier update was interrupted", async () => {
    node({
      status: {
        ...IDLE,
        needsRecovery: true,
        available: RELEASE,
        record: {
          updateId: "u0",
          kind: "update",
          stage: "running",
          targetVersion: RELEASE.version,
          failure: null,
          updatedAt: "2026-12-07T11:55:00.000Z",
        },
      },
    });
    const root = await mount();
    await until(() => shown().includes("update was interrupted"));
    expect(shown()).toContain("docker exec alloco alloco update status");
    expect(shown()).toContain("alloco update resume");
    expect(shown()).toContain("Changes made since the update began may be lost");
    expect(shown()).toContain("Scheduled backups are paused");
    expect(shown()).toContain("Interrupted");
    expect(shown()).not.toContain("Updating1.1.0");
    expect(hasButton("Update to 1.1.0")).toBe(false);
    await act(async () => root.unmount());
  });

  it("says resuming a rollback only finishes it", async () => {
    node({
      status: {
        ...IDLE,
        needsRecovery: true,
        record: {
          updateId: "u0",
          kind: "update",
          stage: "awaiting_previous",
          targetVersion: RELEASE.version,
          failure: null,
          updatedAt: "2026-12-07T11:55:00.000Z",
        },
      },
    });
    const root = await mount();
    await until(() => shown().includes("finish restoring the previous release"));
    expect(shown()).not.toContain("may be lost");
    await act(async () => root.unmount());
  });

  it("says an interrupted restart is a restart, not a release update", async () => {
    node({
      status: {
        ...IDLE,
        needsRecovery: true,
        record: {
          updateId: "r0",
          kind: "restart",
          stage: "running",
          targetVersion: IDLE.version,
          failure: null,
          updatedAt: "2026-12-07T11:55:00.000Z",
        },
      },
    });
    const root = await mount();
    await until(() => shown().includes("The restart was interrupted"));
    expect(shown()).toContain("If the restarted node fails its health check on resume");
    expect(shown()).not.toContain("previous release");
    await act(async () => root.unmount());
  });

  it("says a rolled back restart is a restart, not a release update", async () => {
    node({
      status: {
        ...IDLE,
        record: {
          updateId: "r0",
          kind: "restart",
          stage: "rolled_back",
          targetVersion: IDLE.version,
          failure: "the restarted node never answered",
          updatedAt: "2026-12-07T12:01:00.000Z",
        },
      },
    });
    const root = await mount();
    await until(() => shown().includes("The restart rolled back"));
    expect(shown()).toContain("alloco runs as it did before");
    expect(shown()).not.toContain("previous release");
    await act(async () => root.unmount());
  });

  it("shows a rolled back update's failure", async () => {
    node({
      status: {
        ...IDLE,
        record: {
          updateId: "u0",
          kind: "update",
          stage: "rolled_back",
          targetVersion: "1.1.0",
          failure: "1.1.0 failed to start: it never answered",
          updatedAt: "2026-12-07T12:01:00.000Z",
        },
      },
    });
    const root = await mount();
    await until(() => shown().includes("Rolled back"));
    expect(document.body.querySelector('[role="status"]')?.textContent).toContain(
      "1.1.0 failed to start: it never answered",
    );
    await act(async () => root.unmount());
  });
});
