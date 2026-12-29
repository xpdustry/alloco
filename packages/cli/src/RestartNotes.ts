import * as Spans from "@alloco/core/fibers/Spans.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import * as Render from "./CliRender.ts";
import * as Settings from "./CliSettings.ts";

const listAt = (value: unknown, path: string) => {
  const found = Render.at(value, path);
  return Array.isArray(found) ? found : [];
};

const waiting = (what: ReadonlyArray<unknown>, how: string) =>
  what.length === 0 ? [] : [`note: saved, but waiting for a restart: ${what.join(", ")}. ${how}`];

/** The servers whose settings a change can have made to wait: the one it names, or a project's. */
const serversAt = Effect.fnUntraced(function* (params: Client.Values) {
  if ("unitId" in params) {
    const answer = yield* Client.request("catalog.getUnit", { ...Client.EMPTY, params });
    return [Render.at(answer, "unit")];
  }
  const answer = yield* Client.request("catalog.listUnits", { ...Client.EMPTY, params });
  return listAt(answer, "units");
});

const linesOf = Effect.fnUntraced(function* (params: Client.Values, answer: unknown) {
  if (!("unitId" in params) && !("projectId" in params)) {
    const how =
      Render.at(answer, "restart.supported") === false
        ? `Restart alloco on its host: ${String(Render.at(answer, "restart.unsupportedReason"))}`
        : "Run: alloco system restart";
    return waiting(listAt(answer, "pendingRestart"), how);
  }
  const known = Render.at(answer, "unit");
  const servers = known === undefined ? yield* serversAt(params) : [known];
  return Arr.flatMap(servers, (unit) =>
    waiting(
      listAt(unit, "config.pendingRestartReasons"),
      `Run: alloco unit restart ${String(Render.at(unit, "id"))}`,
    ),
  );
});

/** Tells a person what a saved change still waits for, once the command that made it is done. */
export const note = Effect.fn("Restarts.note")(function* (params: Client.Values, answer?: unknown) {
  if ((yield* Settings.Json) || (yield* Settings.NoWait)) return;
  if (!(yield* Render.InteractiveErr)) return;
  const said = Effect.flatMap(linesOf(params, answer), (lines) =>
    Effect.forEach(lines, Render.err, { concurrency: 1, discard: true }),
  );
  const services = yield* Spans.services<Effect.Services<typeof said>>();
  yield* Calls.afterwards(Effect.provideContext(said, services));
});
