import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { CloudflareDns, type RecordInput } from "./CloudflareDns.ts";
import { CloudflareDnsError } from "./DomainErrors.ts";

interface FakeRecord extends Omit<RecordInput, "comment"> {
  readonly id: string;
  readonly zoneId: string;
  readonly comment: string | null;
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

type Operation =
  | "findZone"
  | "listRecords"
  | "readRecord"
  | "createRecord"
  | "updateRecord"
  | "deleteRecord";

interface Shape {
  readonly records: Effect.Effect<ReadonlyArray<FakeRecord>>;
  /** Adds a record alloco did not create, as a person editing the zone by hand would. */
  readonly seed: (
    zone: string,
    record: Omit<FakeRecord, "id" | "zoneId" | "comment"> & { readonly comment?: string },
  ) => Effect.Effect<string>;
  /** Changes a record behind alloco's back, as a person editing it at Cloudflare would. */
  readonly edit: (
    id: string,
    changes: Partial<Pick<FakeRecord, "name" | "content" | "proxied" | "comment">>,
  ) => Effect.Effect<void>;
  /** Removes a record behind alloco's back. */
  readonly drop: (id: string) => Effect.Effect<void>;
  /** Fails the next `operation` with `status`; for `createRecord`, `applied` keeps the record created. */
  readonly failNext: (
    operation: Operation,
    options?: { readonly status?: number; readonly applied?: boolean },
  ) => Effect.Effect<void>;
  /** Sets the status Cloudflare holds `zone` in from now on; `null` hides the zone from every token. */
  readonly zone: (zone: string, status: string | null) => Effect.Effect<void>;
  /** While down, every call fails as if Cloudflare could not be reached. */
  readonly down: (down: boolean) => Effect.Effect<void>;
  /** How many calls of any kind alloco has made. */
  readonly calls: Effect.Effect<number>;
  /** Runs `effect` once, just before the next `operation` is answered. */
  readonly before: (operation: Operation, effect: Effect.Effect<void>) => Effect.Effect<void>;
  /** Runs `effect` once, once the next `operation` is answered and before alloco hears the answer. */
  readonly after: (operation: Operation, effect: Effect.Effect<void>) => Effect.Effect<void>;
  /** Every mutating call, in order: `createRecord <name>`, `updateRecord <id>`, `deleteRecord <id>`. */
  readonly writes: Effect.Effect<ReadonlyArray<string>>;
}

export class FakeCloudflareDnsControl extends Context.Service<FakeCloudflareDnsControl, Shape>()(
  "alloco/domains/FakeCloudflareDnsControl",
) {}

interface Failure {
  readonly status: number;
  readonly applied: boolean;
}

const zoneIdOf = (name: string) => `zone-${name.replaceAll(".", "-")}`;

const make = (options: FakeCloudflareDnsOptions) =>
  Effect.sync(() => {
    const records = new Map<string, FakeRecord>();
    const failures = new Map<Operation, Failure>();
    const hooks = new Map<Operation, Effect.Effect<void>>();
    const afterHooks = new Map<Operation, Effect.Effect<void>>();
    const statuses = new Map<string, string | null>();
    let unreachable = false;
    let calls = 0;
    const writes: Array<string> = [];
    let next = 0;

    const refused = (operation: Operation, status: number, detail: string) =>
      Effect.fail(CloudflareDnsError.make({ operation, status, detail }));

    const failure = (operation: Operation) => {
      const found = failures.get(operation);
      failures.delete(operation);
      return found;
    };

    const zoneById = (zoneId: string): FakeZone | undefined =>
      options.zones === undefined
        ? { name: zoneId }
        : options.zones.find((zone) => zoneIdOf(zone.name) === zoneId);

    const admitted = (token: Redacted.Redacted<string>, zone: FakeZone | undefined) =>
      zone !== undefined &&
      (zone.tokens === undefined || zone.tokens.includes(Redacted.value(token)));

    const guard = (operation: Operation, token: Redacted.Redacted<string>, zoneId: string) => {
      const failed = failure(operation);
      if (failed !== undefined && !failed.applied) {
        return refused(operation, failed.status, "scripted failure");
      }
      if (!admitted(token, zoneById(zoneId))) {
        return refused(operation, 403, "Authentication error (10000)");
      }
      return Effect.succeed(failed);
    };

    const readZone: CloudflareDns["Service"]["readZone"] = (token, zone) => {
      const failed = failure("findZone");
      if (failed !== undefined) return refused("findZone", failed.status, "scripted failure");
      const known: FakeZone | undefined =
        options.zones === undefined
          ? { name: zone }
          : options.zones.find((candidate) => candidate.name === zone);
      const status = statuses.get(zone);
      return admitted(token, known) && status !== null
        ? Effect.succeed({ id: zoneIdOf(zone), status: status ?? known?.status ?? "active" })
        : refused("findZone", 404, `the token sees no zone named ${zone}`);
    };

    const findZone: CloudflareDns["Service"]["findZone"] = (token, zone) =>
      Effect.map(readZone(token, zone), (found) => found.id);

    const listRecords: CloudflareDns["Service"]["listRecords"] = (token, zoneId, name) =>
      Effect.map(guard("listRecords", token, zoneId), () =>
        Array.from(records.values())
          .filter((record) => record.zoneId === zoneId && record.name === name)
          .map(({ id, type, comment }) => ({ id, type, name, comment })),
      );

    const readRecord: CloudflareDns["Service"]["readRecord"] = (token, zoneId, id) =>
      Effect.flatMap(guard("readRecord", token, zoneId), () => {
        const current = records.get(id);
        if (current === undefined || current.zoneId !== zoneId) {
          return refused("readRecord", 404, "Record does not exist. (81044)");
        }
        const { type, name, content, proxied, comment } = current;
        return Effect.succeed({ type, name, content, proxied, comment });
      });

    const insert = (zoneId: string, record: Omit<FakeRecord, "id" | "zoneId">) => {
      next += 1;
      const id = `rec${String(next).padStart(29, "0")}`;
      records.set(id, { ...record, id, zoneId });
      return id;
    };

    const createRecord: CloudflareDns["Service"]["createRecord"] = (token, zoneId, record) =>
      Effect.flatMap(guard("createRecord", token, zoneId), (failed) => {
        writes.push(`createRecord ${record.name}`);
        const id = insert(zoneId, record);
        return failed === undefined
          ? Effect.succeed(id)
          : refused("createRecord", failed.status, "scripted failure after the record was made");
      });

    const updateRecord: CloudflareDns["Service"]["updateRecord"] = (token, zoneId, id, record) =>
      Effect.flatMap(guard("updateRecord", token, zoneId), () => {
        writes.push(`updateRecord ${id}`);
        const current = records.get(id);
        if (current === undefined || current.zoneId !== zoneId) {
          return refused("updateRecord", 404, "Record does not exist. (81044)");
        }
        records.set(id, { ...record, id, zoneId });
        return Effect.void;
      });

    const deleteRecord: CloudflareDns["Service"]["deleteRecord"] = (token, zoneId, id) =>
      Effect.flatMap(guard("deleteRecord", token, zoneId), () => {
        writes.push(`deleteRecord ${id}`);
        const current = records.get(id);
        if (current === undefined || current.zoneId !== zoneId) {
          return refused("deleteRecord", 404, "Record does not exist. (81044)");
        }
        records.delete(id);
        return Effect.void;
      });

    const control = FakeCloudflareDnsControl.of({
      records: Effect.sync(() => Array.from(records.values())),
      seed: (zone, record) =>
        Effect.sync(() => insert(zoneIdOf(zone), { comment: null, ...record })),
      edit: (id, changes) =>
        Effect.sync(() => {
          const current = records.get(id);
          if (current !== undefined) records.set(id, { ...current, ...changes });
        }),
      drop: (id) => Effect.sync(() => void records.delete(id)),
      failNext: (operation, failed = {}) =>
        Effect.sync(
          () =>
            void failures.set(operation, {
              status: failed.status ?? 500,
              applied: failed.applied ?? false,
            }),
        ),
      zone: (zone, status) => Effect.sync(() => void statuses.set(zone, status)),
      down: (down) => Effect.sync(() => void (unreachable = down)),
      calls: Effect.sync(() => calls),
      before: (operation, effect) => Effect.sync(() => void hooks.set(operation, effect)),
      after: (operation, effect) => Effect.sync(() => void afterHooks.set(operation, effect)),
      writes: Effect.sync(() => [...writes]),
    });

    const hooked =
      <Args extends ReadonlyArray<unknown>, A>(
        operation: Operation,
        call: (...args: Args) => Effect.Effect<A, CloudflareDnsError>,
      ) =>
      (...args: Args) =>
        Effect.suspend(() => {
          calls += 1;
          const hook = hooks.get(operation);
          hooks.delete(operation);
          const afterHook = afterHooks.get(operation);
          afterHooks.delete(operation);
          const called = Effect.suspend(() =>
            unreachable
              ? Effect.fail(CloudflareDnsError.make({ operation, detail: "connection refused" }))
              : call(...args),
          );
          const answer = afterHook === undefined ? called : Effect.ensuring(called, afterHook);
          return hook === undefined ? answer : Effect.andThen(hook, answer);
        });

    return {
      client: CloudflareDns.of({
        findZone: hooked("findZone", findZone),
        readZone: hooked("findZone", readZone),
        listRecords: hooked("listRecords", listRecords),
        readRecord: hooked("readRecord", readRecord),
        createRecord: hooked("createRecord", createRecord),
        updateRecord: hooked("updateRecord", updateRecord),
        deleteRecord: hooked("deleteRecord", deleteRecord),
      }),
      control,
    };
  });

/** An in-memory Cloudflare: zone lookups and record edits never leave the process. */
export const layer = (options: FakeCloudflareDnsOptions = {}) =>
  Layer.effectContext(
    Effect.map(make(options), ({ client, control }) =>
      Context.make(CloudflareDns, client).pipe(Context.add(FakeCloudflareDnsControl, control)),
    ),
  );
