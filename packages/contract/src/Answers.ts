/**
 * What the CLI and the MCP server make alike of the node's answers to `/v1` calls: the rights a
 * refusal names, the link it carries, a node briefly out of reach, the operation a change started,
 * the servers it left to restart and the run whose output to show.
 */
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { HttpApiClient } from "effect/http-api";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as Access from "./Access.ts";
import type { Api } from "./Api.ts";
import * as Catalog from "./Catalog.ts";
import * as Events from "./Events.ts";
import * as Ids from "./Ids.ts";
import * as Refusals from "./Refusals.ts";
import * as Runtime from "./Runtime.ts";

const decodeMissing = Schema.decodeUnknownOption(Schema.Array(Access.MissingRight));

/** The rights a refusal names as missing; none when it names none, or none it can read. */
export const missingOf = (problem: Readonly<Record<string, unknown>>) =>
  Option.getOrElse(decodeMissing(problem["missing"]), (): ReadonlyArray<Access.MissingRight> => []);

/**
 * `link` as a person can open it: the node leaves a link relative until it knows its public
 * address, for the client to resolve against the node it called.
 */
export const absoluteLink = (link: string, origin: string | undefined) =>
  origin === undefined || origin === "" || !link.startsWith("/")
    ? link
    : new URL(link, origin).href;

const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/** No answer, or a proxy that lost the node: worth reading again shortly. */
export const transient = (error: unknown) =>
  Effect.map(
    Refusals.read(error),
    (refused) =>
      refused._tag === "unreachable" ||
      ((refused._tag === "status" || refused._tag === "problem") &&
        TRANSIENT_STATUSES.has(refused.status)),
  );

/** How long to wait before reading a node out of reach again: doubling from `interval`, at most 5 seconds, for `patience` in all. */
export const backoff = (interval: Duration.Input, patience: Duration.Input) =>
  Schedule.exponential(interval).pipe(
    Schedule.modifyDelay(({ duration }) =>
      Effect.succeed(Duration.min(duration, Duration.seconds(5))),
    ),
    Schedule.upTo({ duration: patience }),
  );

/** `read`, read again on {@link backoff} while the node is briefly out of reach, as when it restarts. */
export const patiently = <A, E, R>(
  read: Effect.Effect<A, E, R>,
  interval: Duration.Input,
  patience: Duration.Input,
) => Effect.retry(read, { while: transient, schedule: backoff(interval, patience) });

/** Operation states nothing more happens in until someone decides. */
export const FINISHED: ReadonlySet<string> = new Set([
  "done",
  "failed",
  "cancelled",
  "needs_attention",
]);

const isOperationId = Schema.is(Ids.OperationId);

/** The operation an answer names: its `operationId`, or its own `id` when it is one. */
export const operationNamed = (answer: unknown) => {
  if (Predicate.hasProperty(answer, "operationId") && isOperationId(answer.operationId)) {
    return Option.some(answer.operationId);
  }
  return Predicate.hasProperty(answer, "id") && isOperationId(answer.id)
    ? Option.some(answer.id)
    : Option.none();
};

/**
 * Whether a server's container runs other than it is saved, for `reason` when given: the node says
 * so only of a server with a container, since a stopped one starts as saved.
 */
export const awaitsRestart = (unit: Catalog.Unit, reason?: Catalog.PendingRestartReason) =>
  unit.config?.pendingRestart === true &&
  (reason === undefined || unit.config.pendingRestartReasons.includes(reason));

/** The servers among `units` that wait for a restart for `reason`. */
export const awaitingRestart = (
  units: ReadonlyArray<Catalog.Unit>,
  reason: Catalog.PendingRestartReason,
) => Arr.filter(units, (unit) => awaitsRestart(unit, reason));

/**
 * A unit's run output, and which run it is: null for a unit that never ran. `note` says when no
 * recent run has output left to show.
 */
export type LatestRunLogs = Runtime.RunLogs & {
  readonly runId: Ids.RunId | null;
  readonly note?: string;
};

/** Most runs whose logs one look reads before it settles for none. */
const RUNS_READ = 10;

const NOTHING_RECENT =
  "No recent run kept output the console still holds: the newest run with a log is shown, empty.";

/**
 * The newest `limit` lines of the newest run of `unitId` that kept any; else of the newest run
 * that has a log, empty; else of the newest run. A unit that never ran answers no lines. The look
 * stops at the first run whose output aged out of the console, as every older one has too, and
 * after {@link RUNS_READ} runs.
 */
export const latestRunLogs = Effect.fn("Answers.latestRunLogs")(function* (
  api: HttpApiClient.ForApi<typeof Api>,
  unitId: Ids.UnitId,
  limit: number | undefined,
) {
  const query = limit === undefined ? {} : { limit };
  const readOf = (runId: Ids.RunId) =>
    Effect.map(
      api.runtime.readRunLogs({ params: { unitId, runId }, query }),
      (logs): LatestRunLogs => ({ runId, ...logs }),
    );
  let fallback: LatestRunLogs | null = null;
  let before: Ids.RunId | undefined = undefined;
  let newestWithoutLogs: Ids.RunId | null = null;
  let read = 0;
  scan: for (;;) {
    const page: {
      readonly runs: ReadonlyArray<Runtime.UnitRun>;
      readonly nextBefore: Ids.RunId | null;
    } = yield* api.runtime.listUnitRuns({
      params: { unitId },
      query: before === undefined ? {} : { before },
    });
    if (newestWithoutLogs === null && page.runs[0] !== undefined) {
      newestWithoutLogs = page.runs[0].id;
    }
    for (const candidate of Arr.filter(page.runs, (each) => each.hasLogs)) {
      const logs = yield* readOf(candidate.id);
      if (logs.lines.length > 0) return logs;
      fallback ??= logs;
      read += 1;
      if (!logs.available || read >= RUNS_READ) break scan;
    }
    if (page.nextBefore === null) break;
    before = page.nextBefore;
  }
  if (fallback !== null) return { ...fallback, note: NOTHING_RECENT };
  if (newestWithoutLogs === null) {
    const never: LatestRunLogs = { runId: null, lines: [], truncated: false, available: true };
    return never;
  }
  return yield* readOf(newestWithoutLogs);
});

/** `None` when the node refuses the caller this read; any other failure stays one. */
const ifReadable = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.catchIf(
    Effect.asSome(request),
    (error) => Predicate.isTagged(error, "Forbidden") || Predicate.isTagged(error, "NotFound"),
    () => Effect.succeedNone,
  );

const OverviewUnit = Schema.Struct({
  id: Ids.UnitId,
  name: Schema.String,
  kind: Catalog.UnitKind,
  wantedState: Catalog.WantedState,
  observedState: Schema.NullOr(Events.UnitState),
  cause: Schema.NullOr(Schema.String),
});

/** Every organisation, project and server the caller sees, with what needs a look. */
export const Overview = Schema.Struct({
  organisations: Schema.Array(
    Schema.Struct({
      id: Ids.OrgId,
      name: Schema.String,
      revision: Access.Organisation.fields.revision,
      budget: Access.Budget,
      recipePolicy: Access.RecipePolicy,
      dnsIntegrations: Schema.Struct({
        id: Ids.IntegrationId,
        name: Schema.String,
        zone: Schema.String,
      }).pipe(Schema.Array, Schema.NullOr),
      projects: Schema.Array(
        Schema.Struct({
          id: Ids.ProjectId,
          name: Schema.String,
          units: Schema.Array(OverviewUnit),
        }),
      ),
    }),
  ),
  needsAttention: Schema.Array(Runtime.Operation),
  running: Schema.Array(Runtime.Operation),
  openAlerts: Schema.NullOr(
    Schema.Struct({
      count: Schema.Int,
      critical: Schema.Int,
      more: Schema.Boolean.annotate({ description: "`count` is a floor: more are open." }),
    }),
  ),
}).annotate({ identifier: "Overview" });

/** {@link Overview}, read with one call per organisation and project. */
export const overview = Effect.fn("Answers.overview")(function* (
  api: HttpApiClient.ForApi<typeof Api>,
) {
  const orgs = yield* api.access.listOrganisations();
  const organisations = yield* Effect.forEach(
    orgs.organisations,
    Effect.fnUntraced(function* (org) {
      const listed = yield* api.catalog.listProjects({ params: { orgId: org.id } });
      const projects = yield* Effect.forEach(
        listed.projects,
        (project) =>
          Effect.map(api.catalog.listUnits({ params: { projectId: project.id } }), (units) => ({
            id: project.id,
            name: project.name,
            units: Arr.map(units.units, (unit) => ({
              id: unit.id,
              name: unit.name,
              kind: unit.kind,
              wantedState: unit.wantedState,
              observedState: unit.observedState,
              cause: unit.runtime.cause,
            })),
          })),
        { concurrency: 4 },
      );
      const integrations = yield* ifReadable(
        api.gateway.listIntegrations({ params: { orgId: org.id } }),
      );
      return {
        id: org.id,
        name: org.name,
        revision: org.revision,
        budget: org.budget,
        recipePolicy: org.recipePolicy,
        dnsIntegrations: Option.getOrNull(
          Option.map(integrations, (list) =>
            Arr.filterMap(list.integrations, (integration) =>
              integration.kind === "cloudflare"
                ? Result.succeed({
                    id: integration.id,
                    name: integration.name,
                    zone: integration.address,
                  })
                : Result.failVoid,
            ),
          ),
        ),
        projects,
      };
    }),
    { concurrency: 4 },
  );
  const needsAttention = yield* api.operations.listOperations({
    query: { state: "needs_attention" },
  });
  const running = yield* api.operations.listOperations({ query: { state: "running" } });
  const open = yield* ifReadable(
    api.alerts.listAlerts({ query: { state: "open", limit: Runtime.MAX_PAGE_LIMIT } }),
  );
  return {
    organisations,
    needsAttention: needsAttention.operations,
    running: running.operations,
    openAlerts: Option.getOrNull(
      Option.map(open, (list) => ({
        count: list.alerts.length,
        critical: Arr.filter(list.alerts, (alert) => alert.severity === "critical").length,
        more: list.nextBefore !== null,
      })),
    ),
  };
});
