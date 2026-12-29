import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { CloudflareDns, type FoundRecord } from "./CloudflareDns.ts";
import { CloudflareDnsError } from "./DomainErrors.ts";

interface FakeRecord extends FoundRecord {
  readonly zoneId: string;
}

export interface FakeZone {
  readonly name: string;
  /** Tokens that may read and edit the zone; every token may when omitted. */
  readonly tokens?: ReadonlyArray<string>;
  /** `active` when omitted; `pending` is a zone someone added without delegating the name to Cloudflare. */
  readonly status?: string;
}

export interface FakeCloudflareDnsOptions {
  /** Zones the fake knows; when omitted, every zone exists and every token may edit it. */
  readonly zones?: ReadonlyArray<FakeZone>;
}

type Operation = "findZone" | "listRecords" | "createRecord" | "updateRecord" | "deleteRecord";

/** What happens to the next call of an operation, once. */
interface Script {
  /** The status it is refused with. */
  readonly status?: number;
  /** Refused only after the record was made. */
  readonly applied?: boolean;
  readonly before?: Effect.Effect<void>;
  readonly after?: Effect.Effect<void>;
}

const isRefusal = Schema.is(CloudflareDnsError);
const zoneIdOf = (name: string) => `zone-${name.replaceAll(".", "-")}`;

const make = (options: FakeCloudflareDnsOptions) => {
  const records = new Map<string, FakeRecord>();
  const scripts = new Map<Operation, Script>();
  const statuses = new Map<string, string | null>();
  const writes: Array<string> = [];
  let unreachable = false;
  let calls = 0;
  let made = 0;

  const zoneOf = (matches: (zone: FakeZone) => boolean): FakeZone | undefined =>
    options.zones === undefined ? { name: "any" } : options.zones.find(matches);

  const admits = (zone: FakeZone | undefined, token: Redacted.Redacted<string>) =>
    zone !== undefined && (zone.tokens?.includes(Redacted.value(token)) ?? true);

  const answer = <A>(operation: Operation, respond: () => A | CloudflareDnsError) =>
    Effect.suspend(() => {
      calls += 1;
      const { status, applied = false, before, after } = scripts.get(operation) ?? {};
      scripts.delete(operation);
      const refuse = (detail: string) =>
        CloudflareDnsError.make({ operation, detail, ...(status === undefined ? {} : { status }) });
      const responded = Effect.suspend(() => {
        if (unreachable)
          return CloudflareDnsError.make({ operation, detail: "connection refused" });
        if (status !== undefined && !applied) return refuse("scripted failure");
        const result = respond();
        if (isRefusal(result)) return result;
        return applied
          ? refuse("scripted failure after the record was made")
          : Effect.succeed(result);
      });
      return Effect.andThen(before ?? Effect.void, responded).pipe(
        Effect.ensuring(after ?? Effect.void),
      );
    });

  /** Answers for a zone the token may edit, and for one of its records when `id` is given. */
  const inZone = <A>(
    operation: Operation,
    token: Redacted.Redacted<string>,
    zoneId: string,
    respond: () => A,
    id?: string,
  ) =>
    answer(operation, () => {
      const refuse = (status: number, detail: string) =>
        CloudflareDnsError.make({ operation, status, detail });
      if (
        !admits(
          zoneOf((zone) => zoneIdOf(zone.name) === zoneId),
          token,
        )
      ) {
        return refuse(403, "Authentication error (10000)");
      }
      if (operation !== "listRecords") writes.push(`${operation} ${id ?? "new"}`);
      return id !== undefined && records.get(id)?.zoneId !== zoneId
        ? refuse(404, "Record does not exist. (81044)")
        : respond();
    });

  const store = (record: Omit<FakeRecord, "id">, id = `rec${++made}`) => {
    const stored = { ...record, id };
    records.set(id, stored);
    return stored;
  };

  const client = CloudflareDns.of({
    readZone: (token, name) =>
      answer("findZone", () => {
        const zone = zoneOf((candidate) => candidate.name === name);
        const status = statuses.get(name) ?? zone?.status ?? "active";
        return admits(zone, token) && statuses.get(name) !== null
          ? { id: zoneIdOf(name), name, status }
          : CloudflareDnsError.make({
              operation: "findZone",
              status: 404,
              detail: `the token sees no zone named ${name}`,
            });
      }),
    listRecords: (token, zoneId) =>
      inZone("listRecords", token, zoneId, () =>
        Array.from(records.values()).filter((record) => record.zoneId === zoneId),
      ),
    createRecord: (token, zoneId, record) =>
      inZone("createRecord", token, zoneId, () => store({ ...record, zoneId })),
    updateRecord: (token, zoneId, id, record) =>
      inZone("updateRecord", token, zoneId, () => store({ ...record, zoneId }, id), id),
    deleteRecord: (token, zoneId, id) =>
      inZone("deleteRecord", token, zoneId, () => void records.delete(id), id),
  });

  const script = (operation: Operation, next: Script) =>
    Effect.sync(() => void scripts.set(operation, { ...scripts.get(operation), ...next }));

  const control = {
    records: Effect.sync(() => Array.from(records.values())),
    /** Adds a record Alloco did not create, as a person editing the zone by hand would. */
    seed: (zone: string, record: Omit<FoundRecord, "id">) =>
      Effect.sync(() => store({ ...record, zoneId: zoneIdOf(zone) }).id),
    /** Changes a record behind Alloco's back, as a person editing it at Cloudflare would. */
    edit: (id: string, changes: Partial<FoundRecord>) =>
      Effect.sync(() => {
        const current = records.get(id);
        if (current !== undefined) records.set(id, { ...current, ...changes });
      }),
    drop: (id: string) => Effect.sync(() => void records.delete(id)),
    failNext: (operation: Operation, { status = 500, applied = false }: Script = {}) =>
      script(operation, { status, applied }),
    /** Sets the status Cloudflare holds `zone` in from now on; `null` hides the zone from every token. */
    zone: (zone: string, status: string | null) =>
      Effect.sync(() => void statuses.set(zone, status)),
    /** While down, every call fails as if Cloudflare could not be reached. */
    down: (down: boolean) => Effect.sync(() => void (unreachable = down)),
    calls: Effect.sync(() => calls),
    /** Runs `effect` once, just before the next `operation` is answered. */
    before: (operation: Operation, before: Effect.Effect<void>) => script(operation, { before }),
    /** Runs `effect` once, when the next `operation` is answered and before Alloco hears of it. */
    after: (operation: Operation, after: Effect.Effect<void>) => script(operation, { after }),
    /** Every change asked for, in order: `createRecord new`, `updateRecord <id>`, `deleteRecord <id>`. */
    writes: Effect.sync((): ReadonlyArray<string> => [...writes]),
  };
  return { client, control };
};

export class FakeCloudflareDnsControl extends Context.Service<
  FakeCloudflareDnsControl,
  ReturnType<typeof make>["control"]
>()("alloco/domains/FakeCloudflareDnsControl") {}

/** An in-memory Cloudflare: zone lookups and record edits never leave the process. */
export const layer = (options: FakeCloudflareDnsOptions = {}) =>
  Layer.effectContext(
    Effect.sync(() => {
      const { client, control } = make(options);
      return Context.make(CloudflareDns, client).pipe(
        Context.add(FakeCloudflareDnsControl, control),
      );
    }),
  );
