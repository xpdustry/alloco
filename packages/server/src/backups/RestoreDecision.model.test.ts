import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import { type Ending, placementOf, recorded } from "./RestoreDecision.ts";

const servers = ["running", "paused", "stopped"] as const;
type Server = (typeof servers)[number];

const restart = ["start", "startPaused", "leave"];
const resume = ["resume", "resume", "leave"];
const defer = ["leave", "leave", "leave"];
const stop = ["keepStopped", "keepStopped", "keepStopped"];

it.each([
  { phase: null, normal: restart, abandoned: resume },
  { phase: "fetched", normal: restart, abandoned: resume },
  { phase: "writing", normal: stop, abandoned: stop },
  { phase: "replaced", normal: restart, abandoned: defer },
] as const)(
  "releases running, paused and stopped servers at $phase",
  ({ phase, normal, abandoned }) => {
    for (const keepStopped of [false, true]) {
      const actions = (aborted: boolean) =>
        servers.map((before) => placementOf(before, { phase, keepStopped, abandoned: aborted }));
      const keep = phase === "replaced" && keepStopped;
      assert.deepStrictEqual(actions(false), keep ? stop : normal);
      assert.deepStrictEqual(actions(true), keep ? stop : abandoned);
    }
  },
);

interface State {
  readonly at:
    | "replace"
    | "writing"
    | "replaceFailed"
    | "start"
    | "startFailed"
    | "released"
    | "settled"
    | "accepted";
  readonly requested: boolean;
  readonly original: Server;
  readonly before: Server | null;
  readonly keepStopped: boolean;
  readonly wanted: boolean;
  readonly observed: Server;
  readonly data: "original" | "partial" | "restored";
  readonly blocked: boolean;
  readonly phase: Ending["phase"];
}

const stoppedServers = function* (): Generator<State> {
  for (const original of servers) {
    for (const requested of [false, true]) {
      const before = recorded(requested ? "running" : "stopped", original);
      assert.strictEqual(before, requested ? original : null);
      for (const keepStopped of [false, true]) {
        yield {
          at: "replace",
          requested,
          original,
          before,
          keepStopped,
          wanted: requested,
          observed: "stopped",
          data: "original",
          blocked: false,
          phase: null,
        };
      }
    }
  }
};

const release = (state: State, abandoned: boolean): State => {
  const { before, phase, keepStopped } = state;
  const released = { ...state, at: "released" } as const;
  if (before === null) return released;
  const action = placementOf(before, { phase, keepStopped, abandoned });
  if (action === "leave") return released;
  if (action === "keepStopped") return { ...released, wanted: false, observed: "stopped" };
  return { ...released, wanted: true, observed: action === "startPaused" ? "paused" : "running" };
};

it("keeps partial data offline and restores server intent across retries and abandonment", () => {
  const visited = explore<State>({
    initial: stoppedServers(),
    maxStates: 500,
    *steps(state) {
      switch (state.at) {
        case "replace":
          yield ["abandon before fetch", release(state, true)];
          yield ["abandon after fetch", release({ ...state, phase: "fetched" }, true)];
          yield ["begin write", { ...state, phase: "writing", blocked: true, at: "writing" }];
          return;
        case "writing": {
          if (state.data === "original") {
            yield [
              "worker refuses before writing",
              release({ ...state, phase: "fetched", blocked: false }, true),
            ];
          }
          yield ["interrupted write", { ...state, data: "partial", at: "replaceFailed" }];
          const verified = {
            ...state,
            data: "restored",
            phase: "replaced",
            blocked: false,
          } as const;
          yield ["verified", { ...verified, at: "start" }];
          yield ["failed after verification", { ...verified, at: "replaceFailed" }];
          return;
        }
        case "start": {
          const started = release(state, false);
          yield ["start", started];
          yield ["failed before start", { ...state, at: "startFailed" }];
          yield ["failed after start", { ...started, at: "startFailed" }];
          return;
        }
        case "replaceFailed":
        case "startFailed":
          yield ["retry", { ...state, at: state.data === "restored" ? "start" : "writing" }];
          yield ["abandon", release(state, true)];
          return;
        case "released":
          yield [
            "reconcile",
            { ...state, observed: state.wanted ? "running" : "stopped", at: "settled" },
          ];
          return;
        case "settled":
          if (state.blocked)
            yield ["accept partial files", { ...state, blocked: false, at: "accepted" }];
          return;
        case "accepted":
          return;
      }
    },
    rules: {
      "partial data stays blocked until accepted": (s) =>
        s.data !== "partial" || s.at === "accepted" || s.blocked,
      "blocked servers stay stopped": (s) =>
        !s.blocked || (s.observed === "stopped" && s.data !== "restored"),
      "a stopped server stays stopped": (s) =>
        s.requested || (!s.wanted && s.observed === "stopped"),
      "unchanged files let a previously live server resume": (s) =>
        s.at !== "released" ||
        s.data !== "original" ||
        !s.requested ||
        s.observed === (s.original === "stopped" ? "stopped" : "running"),
      "reconciliation respects the requested final state": (s) =>
        s.at !== "settled" ||
        s.wanted ===
          (s.requested && s.data !== "partial" && !(s.data === "restored" && s.keepStopped)),
    },
  });
  assert.strictEqual(visited, 204);
});
