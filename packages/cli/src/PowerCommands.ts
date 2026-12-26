/**
 * Power commands poll the server directly. They have no operation ID and `operation` is null
 * in JSON. A start or restart waits for its run to become ready. A stop waits for all runs to end.
 * Count the initial request against `--timeout` because the node waits for shutdown before it
 * answers a stop or restart. With `--no-wait` the CLI returns that first response.
 */
import { type Catalog, type Ids, Runtime } from "@alloco/contract";
import { Command } from "effect/cli";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { EXIT } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Settings from "./CliSettings.ts";

type Waited = Exclude<Runtime.PowerAction, "cancel_wait">;

/**
 * The run a start or restart waits for: `undefined` when the node did not name one (older nodes),
 * `null` until a start's run opens.
 */
type Followed = Ids.RunId | null | undefined;

interface Observed {
  readonly unit: Catalog.Unit;
  readonly followed: Followed;
}

const powerShown = (landed: boolean) =>
  Calls.outcome(Runtime.PowerActionResult, (result) => [
    `${result.action}: ${result.unitId} is ${Render.orDash(result.state)}${landed && result.action !== "stop" ? ", ready" : ""}`,
  ]);
const showPower = (result: Runtime.PowerActionResult) =>
  powerShown(false)({ answer: result, operation: null });
const showLanded = (result: Runtime.PowerActionResult) =>
  powerShown(true)({ answer: result, operation: null });

const endpointOf = (api: Client.V1, action: Runtime.PowerAction) => {
  const endpoints = {
    start: api.runtime.startUnit,
    stop: api.runtime.stopUnit,
    restart: api.runtime.restartUnit,
    cancel_wait: api.runtime.cancelUnitWait,
  } satisfies Readonly<Record<Runtime.PowerAction, unknown>>;
  return endpoints[action];
};

const AT_REST: ReadonlySet<string> = new Set(["new", "stopped", "halted"]);

const atRest = (unit: Catalog.Unit) =>
  unit.observedState !== null && AT_REST.has(unit.observedState);

const runOf = (unit: Catalog.Unit) =>
  unit.observedState === "running" ? unit.runtime.runId : null;

/**
 * Where a server stands on what was asked of it: there, on its way, somewhere else for good, or
 * on a later run than the one followed. A start is recorded `starting` as it is admitted, so a
 * server at rest after one did not start.
 */
const standing = (
  action: Waited,
  { unit, followed }: Observed,
): "landed" | "pending" | "missed" | "replaced" => {
  if (action === "stop") {
    if (atRest(unit)) return "landed";
    return unit.wantedState === "running" ? "missed" : "pending";
  }
  const run = runOf(unit);
  // The node closes the run before, and records the one it names, before it answers: any other
  // run read since came later, even when the followed one ended before a poll saw it.
  if (Predicate.isString(followed) && run !== null && run !== followed) return "replaced";
  if (run !== null && (followed === undefined || run === followed) && unit.runtime.ready) {
    return "landed";
  }
  return atRest(unit) || unit.wantedState === "stopped" ? "missed" : "pending";
};

const GOAL: Readonly<Record<Waited, string>> = {
  start: "be ready",
  restart: "be ready again",
  stop: "stop",
};

const seen = (unit: Catalog.Unit | null) => {
  if (unit === null) return "unread";
  const state = Render.orDash(unit.observedState);
  return unit.observedState === "running" && !unit.runtime.ready ? `${state}, not ready` : state;
};

const followUpOf = (unitId: Ids.UnitId) => `read it with: alloco unit get ${unitId}`;

const timedOut = (
  unitId: Ids.UnitId,
  action: Waited,
  last: Catalog.Unit | null,
): Calls.Refusal => ({
  code: EXIT.waitTimedOut,
  wire: {
    title: "wait timed out",
    unitId,
    action,
    state: last?.observedState ?? null,
    ready: last?.runtime.ready ?? null,
  },
  lines: [
    `error: stopped waiting; ${unitId} is ${seen(last)} and its ${action} keeps going`,
    `  ${followUpOf(unitId)}`,
  ],
});

const readUnit = (api: Client.V1, unitId: Ids.UnitId) =>
  Effect.map(api.catalog.getUnit({ params: { unitId } }), (read) => read.unit);

/** How long a timed-out wait reads the server once more to say where it stands. */
const LAST_LOOK = Duration.seconds(5);

/** `--timeout` passed with the action itself, `answered` or not: says where the server stands now. */
const overran = Effect.fn("Power.overran")(function* (
  api: Client.V1,
  unitId: Ids.UnitId,
  action: Waited,
  answered: boolean,
) {
  const now = yield* readUnit(api, unitId).pipe(Effect.option, Effect.timeoutOption(LAST_LOOK));
  const last = Option.getOrNull(Option.flatten(now));
  const refusal = timedOut(unitId, action, last);
  if (answered) return yield* Calls.refuseWith(refusal);
  return yield* Calls.refuseWith({
    ...refusal,
    wire: { ...refusal.wire, title: "sent, end unknown" },
    lines: [
      `error: stopped waiting before the node answered, so the ${action} may not have started; ${unitId} is ${seen(last)}`,
      `  ${followUpOf(unitId)}`,
    ],
  });
});

const landed = Effect.fn("Power.landed")(function* (
  api: Client.V1,
  unitId: Ids.UnitId,
  action: Waited,
  asked: Followed,
) {
  const followUp = followUpOf(unitId);
  let followed = asked;
  const reading = Effect.map(readUnit(api, unitId), (unit): Observed => {
    // A start named no run yet: it follows the first one that opens.
    if (followed === null) followed = runOf(unit);
    return { unit, followed };
  });
  const last = yield* Calls.watched(reading, {
    settled: (read) => standing(action, read) !== "pending",
    waitingFor: () =>
      `Waiting for ${unitId} to ${GOAL[action]}; Ctrl-C stops waiting, not the ${action}.`,
    keepsGoing: `the ${action} of ${unitId} keeps going`,
    followUp,
    // The node took the action: a wait that breaks off says so, as for an operation.
    accepted: {
      handles: { unitId, action },
      stateOf: (read) => read?.unit.observedState ?? null,
    },
  });
  const { unit } = last;
  const where = standing(action, last);
  if (where === "landed") return unit;
  if (where === "replaced") {
    const detail = `run ${runOf(unit)} took over from ${last.followed} before it was ready`;
    return yield* Calls.refuseWith({
      code: EXIT.operationFailed,
      wire: {
        title: `${action} failed`,
        detail,
        unitId,
        state: unit.observedState,
        wantedState: unit.wantedState,
      },
      lines: [`error: ${unitId} did not ${action}: ${detail}`, `  ${followUp}`],
    });
  }
  return yield* didNot(action, unit);
});

/** Why `unit` did not end up where `action` asked: it rests, halted, or was stopped meanwhile. */
const didNot = (action: Waited, unit: Catalog.Unit) => {
  const unitId = unit.id;
  const cause = unit.runtime.cause;
  return Calls.refuseWith({
    code: EXIT.operationFailed,
    wire: {
      title: `${action} failed`,
      detail: cause,
      unitId,
      state: unit.observedState,
      wantedState: unit.wantedState,
    },
    lines: [
      `error: ${unitId} did not ${action}: it is ${seen(unit)} (wants ${unit.wantedState})`,
      ...(cause === null ? [] : [`  detail: ${cause}`]),
    ],
  });
};

/**
 * Where a server restarted by an operation stands: a later run than `previous` (any run, when it
 * was not running) passed its check, or it halted or was stopped meanwhile. Between runs a
 * restarting server reads `stopped`, so only `--timeout` ends a run that never comes.
 */
const standingAfter = (
  unit: Catalog.Unit,
  previous: Ids.RunId | null,
): "landed" | "pending" | "missed" => {
  const run = runOf(unit);
  if (run !== null && run !== previous && unit.runtime.ready) return "landed";
  return unit.wantedState === "stopped" || unit.observedState === "halted" ? "missed" : "pending";
};

/**
 * Whether an operation such as a deploy may restart `unitId`, and the run it would replace:
 * `null` when it is not running yet, as when it is starting. One that waits for its dependencies
 * goes on waiting.
 */
export const restartable = (api: Client.V1, unitId: Ids.UnitId) =>
  Effect.map(readUnit(api, unitId), (unit) =>
    unit.wantedState === "running" && unit.observedState !== "waiting"
      ? Option.some(runOf(unit))
      : Option.none(),
  );

/**
 * Waits for a run after `previous` to be ready, once an operation such as a deploy asked for the
 * restart that ends `previous`.
 */
export const readyAfter = Effect.fn("Power.readyAfter")(function* (
  api: Client.V1,
  unitId: Ids.UnitId,
  previous: Ids.RunId | null,
) {
  const unit = yield* Calls.watched(readUnit(api, unitId), {
    settled: (read) => standingAfter(read, previous) !== "pending",
    waitingFor: () =>
      `Waiting for ${unitId} to ${GOAL.restart}; Ctrl-C stops waiting, not the restart.`,
    keepsGoing: `the restart of ${unitId} keeps going`,
    followUp: followUpOf(unitId),
    accepted: {
      handles: { unitId, action: "restart" },
      stateOf: (read) => read?.observedState ?? null,
    },
  });
  if (standingAfter(unit, previous) === "landed") return unit;
  return yield* didNot("restart", unit);
});

export const command = (name: string, description: string, action: Runtime.PowerAction) =>
  Command.make(name, { unit: Args.unit }, ({ unit }) =>
    Effect.gen(function* () {
      const api = yield* Client.connect;
      const send = Calls.call(endpointOf(api, action)({ params: { unitId: unit } }));
      if (action === "cancel_wait" || !(yield* Calls.waiting)) {
        return yield* Effect.flatMap(send, showPower);
      }
      const limit = yield* Settings.Timeout;
      const [took, sent] = yield* Effect.timed(
        Option.match(limit, {
          onNone: () => Effect.asSome(send),
          onSome: (duration) => Effect.timeoutOption(send, duration),
        }),
      );
      const left = Option.map(limit, (duration) => Duration.subtract(duration, took));
      if (Option.isNone(sent) || Option.exists(left, (rest) => !Duration.isPositive(rest))) {
        return yield* overran(api, unit, action, Option.isSome(sent));
      }
      const result = sent.value;
      const read = yield* landed(api, unit, action, result.runId).pipe(
        Effect.provideService(Settings.Timeout, left),
      );
      yield* showLanded({
        ...result,
        state: read.observedState,
        ...(result.runId === undefined ? {} : { runId: runOf(read) }),
      });
    }),
  ).pipe(Command.withDescription(description));
