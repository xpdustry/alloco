/**
 * A start, stop, restart or deploy is accepted before its run is there. These waits read the server
 * until it is where it was asked to be, or cannot get there.
 */
import { Ids, type Runtime } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import { EXIT } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";

/** How long a run without a readiness check must last: one that crashes at boot is ready at first. */
export const Lasting = Context.Reference<Duration.Input>("alloco/cli/Lasting", {
  defaultValue: () => "10 seconds",
});

const AT_REST: ReadonlySet<string | null> = new Set(["new", "stopped", "halted"]);

type Unit = Effect.Success<ReturnType<typeof readUnit>>;

const readUnit = Effect.fn("Waits.readUnit")(function* (unitId: Ids.UnitId) {
  const api = yield* Client.connect;
  const { unit } = yield* api.catalog.getUnit({ params: { unitId } });
  return unit;
});

const runOf = (unit: Unit) => (unit.observedState === "running" ? unit.runtime.runId : null);

type Verdict = { readonly wait: true } | { readonly wait: false; readonly failed?: string };

const WAIT: Verdict = { wait: true };
const LANDED: Verdict = { wait: false };
const failed = (why: string): Verdict => ({ wait: false, failed: why });

const stopped = (unit: Unit): Verdict => {
  if (AT_REST.has(unit.observedState)) return LANDED;
  return unit.wantedState === "running" ? failed("it was started again") : WAIT;
};

/** Where a run stands that began `since`: ready, too late, or still on its way. */
const readiness = (unit: Unit, lastedMillis: number, enoughMillis: number): Verdict => {
  const { ready, readinessProbe, readyLate } = unit.runtime;
  if (ready && (readinessProbe !== null || lastedMillis >= enoughMillis)) return LANDED;
  return !ready && readyLate
    ? failed(`it is not ready in time: ${readinessProbe?.detail ?? "no probe answered"}`)
    : WAIT;
};

const asUnitId = Schema.decodeUnknownEffect(Ids.UnitId);

const finished = Effect.fn("Waits.finished")(function* (
  unitId: Ids.UnitId,
  action: string,
  judge: (unit: Unit, lastedMillis: number, enoughMillis: number) => Verdict,
) {
  yield* Calls.accept({ unitId, action }, `read it with: alloco unit get ${unitId}`);
  const enough = yield* Effect.map(Lasting, Duration.toMillis);
  let run: Ids.RunId | null = null;
  let since = 0;
  const { unit, verdict } = yield* Calls.until(
    Effect.gen(function* () {
      const read = yield* readUnit(unitId);
      const now = yield* Clock.currentTimeMillis;
      if (runOf(read) !== run) since = now;
      run = runOf(read);
      return { unit: read, verdict: judge(read, now - since, enough) };
    }),
    (seen) => !seen.verdict.wait,
  );
  yield* Calls.settled;
  if (!verdict.wait && verdict.failed === undefined) {
    return { state: unit.observedState, ready: unit.runtime.ready };
  }
  const why = verdict.wait ? "" : (verdict.failed ?? "");
  const state = `${unit.observedState} (wants ${unit.wantedState})`;
  return yield* Calls.refuse({
    code: EXIT.operationFailed,
    wire: {
      title: `${action} failed`,
      detail: why,
      cause: unit.runtime.cause,
      unitId,
      state: unit.observedState,
      wantedState: unit.wantedState,
    },
    lines: [
      `error: the ${action} of ${unitId} failed: ${why}; it is ${state}`,
      ...(unit.runtime.cause === null ? [] : [`  detail: ${unit.runtime.cause}`]),
      `  read its log with: alloco unit logs ${unitId}`,
    ],
  });
});

/** Waits for the run a power action asked for, or for none to be left. */
export const power =
  (action: Exclude<Runtime.PowerAction, "cancel_wait">) => (params: Client.Values) =>
    Effect.map(asUnitId(params["unitId"]), (unitId) => (answer: unknown) => {
      if (action === "stop") return finished(unitId, action, stopped);
      // The node names a restart's run; a start's is the first one that opens.
      let followed: unknown = Render.at(answer, "runId") ?? null;
      return finished(unitId, action, (unit, lasted, enough) => {
        const run = runOf(unit);
        followed ??= run;
        if (run !== null && run !== followed) return failed(`run ${run} took over`);
        if (run !== null) return readiness(unit, lasted, enough);
        return AT_REST.has(unit.observedState) || unit.wantedState === "stopped"
          ? failed("it does not run")
          : WAIT;
      });
    });

/** Waits for a run of the image a deploy put on a server that is to run. */
export const deploy = Effect.fn("Waits.deploy")(function* (params: Client.Values) {
  const unitId = yield* asUnitId(params["unitId"]);
  const before = yield* readUnit(unitId);
  return Effect.fn("Waits.deployed")(function* (answer: unknown) {
    const operationId = Render.at(answer, "operationId");
    const after = yield* readUnit(unitId);
    if (after.wantedState === "stopped" || after.observedState === "waiting") return {};
    // An image that did not change leaves the run it has.
    const replaced = runOf(before);
    const kept =
      replaced !== null && runOf(after) === replaced && after.config?.pendingRestart !== true;
    if (kept) return { state: after.observedState, ready: after.runtime.ready };
    return yield* finished(unitId, "deploy", (unit, lasted, enough) => {
      if (unit.runtime.deployId !== operationId) return failed("its image was changed again");
      const run = runOf(unit);
      if (run !== null && run !== replaced) return readiness(unit, lasted, enough);
      // Between two runs a restarting server reads `stopped`.
      return unit.wantedState === "stopped" || unit.observedState === "halted"
        ? failed("it does not run")
        : WAIT;
    });
  });
});
