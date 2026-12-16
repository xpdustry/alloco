import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

import type * as IdPrefixes from "./pure/IdPrefixes.ts";
import { LONG_SUFFIX_PATTERN, SUFFIX_PATTERN } from "./pure/IdSuffix.ts";
import * as ShortIds from "./pure/ShortIds.ts";

export { SUFFIX_PATTERN };

// ES2025 lib omits Web Crypto's global typing.
declare const crypto: { getRandomValues<T extends Uint8Array<ArrayBuffer>>(array: T): T };

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

const toNumber = (bytes: Uint8Array) => bytes.reduce((value, byte) => value * 256 + byte, 0);

const digits = (value: number, length: number) =>
  Arr.join(
    Array.from(value.toString(32).padStart(length, "0"), (digit) =>
      ALPHABET.charAt(Number.parseInt(digit, 32)),
    ),
    "",
  );

export const uuidv7 = (unixMillis: number, random: Uint8Array): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(16);
  for (let index = 0; index < 6; index++) {
    bytes[index] = Math.floor(unixMillis / 2 ** (8 * (5 - index))) % 256;
  }
  bytes.set(random.subarray(0, 10), 6);
  bytes[6] = 0x70 | ((random[0] ?? 0) & 0x0f);
  bytes[8] = 0x80 | ((random[2] ?? 0) & 0x3f);
  return bytes;
};

/** Encodes 128 bits in chunks below 2^53 to avoid BigInt allocation. */
export const encode = (bytes: Uint8Array): string =>
  digits(toNumber(bytes.subarray(0, 6)), 10) +
  digits(toNumber(bytes.subarray(6, 11)), 8) +
  digits(toNumber(bytes.subarray(11, 16)), 8);

interface MonotonicState {
  lastMillis: number;
  lastSeq: number;
}

// RFC 9562 §6.2 Method 1: monotonic 12-bit rand_a sequence within the same millisecond,
// scoped per Clock instance so production shares one sequence while each TestClock starts fresh.
const states = new WeakMap<Clock.Clock, MonotonicState>();

/** Generates an unprefixed UUIDv7 in the ID alphabet for non-entity values such as boot epochs. */
export const unprefixed = Effect.fn("Ids.unprefixed")(function* () {
  return yield* Clock.clockWith((clock) =>
    Effect.map(clock.currentTimeMillis, (now) => {
      let state = states.get(clock);
      if (state === undefined) {
        state = { lastMillis: -1, lastSeq: 0 };
        states.set(clock, state);
      }
      const random = crypto.getRandomValues(new Uint8Array(10));
      let millis = now;
      let seq: number;
      if (millis > state.lastMillis) {
        seq = (((random[0] ?? 0) & 0x07) << 8) | (random[1] ?? 0);
      } else {
        millis = state.lastMillis;
        seq = state.lastSeq + 1;
        if (seq > 0x0fff) {
          millis += 1;
          seq = 0;
        }
      }
      state.lastMillis = millis;
      state.lastSeq = seq;
      random[0] = (seq >> 8) & 0x0f;
      random[1] = seq & 0xff;
      return encode(uuidv7(millis, random));
    }),
  );
});

const id = <const Name extends string>(
  prefix: string,
  name: Parameters<typeof Schema.brand<Name>>[0],
  suffix = SUFFIX_PATTERN,
) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^${prefix}_${suffix}$`, "u")))
    .pipe(Schema.brand<Name>(name))
    .annotate({ identifier: name });

export const AlertId = id("alr", "AlertId");
export type AlertId = typeof AlertId.Type;
export const HistoryEntryId = id("aud", "HistoryEntryId");
export type HistoryEntryId = typeof HistoryEntryId.Type;
export const BackupId = id("bak", "BackupId");
export type BackupId = typeof BackupId.Type;
export const BuildId = id("bld", "BuildId");
export type BuildId = typeof BuildId.Type;
export const BackupPolicyId = id("bpl", "BackupPolicyId");
export type BackupPolicyId = typeof BackupPolicyId.Type;
export const DnsRecordId = id("dnr", "DnsRecordId");
export type DnsRecordId = typeof DnsRecordId.Type;
export const DomainClaimId = id("dom", "DomainClaimId");
export type DomainClaimId = typeof DomainClaimId.Type;
/** Long only: Docker labels tell installations apart by it, so it is never minted from a counter. */
export const InstallationId = id("ins", "InstallationId", LONG_SUFFIX_PATTERN);
export type InstallationId = typeof InstallationId.Type;
export const IntegrationId = id("int", "IntegrationId");
export type IntegrationId = typeof IntegrationId.Type;
export const InviteId = id("inv", "InviteId");
export type InviteId = typeof InviteId.Type;
export const MembershipId = id("mem", "MembershipId");
export type MembershipId = typeof MembershipId.Type;
export const ManagedFileId = id("mfl", "ManagedFileId");
export type ManagedFileId = typeof ManagedFileId.Type;
export const OperationId = id("op", "OperationId");
export type OperationId = typeof OperationId.Type;
export const OrgId = id("org", "OrgId");
export type OrgId = typeof OrgId.Type;
export const PersonId = id("per", "PersonId");
export type PersonId = typeof PersonId.Type;
export const ProjectId = id("prj", "ProjectId");
export type ProjectId = typeof ProjectId.Type;
export const PortId = id("prt", "PortId");
export type PortId = typeof PortId.Type;
export const RecipeId = id("rcp", "RecipeId");
export type RecipeId = typeof RecipeId.Type;
export const RecipeRevisionId = id("rcv", "RecipeRevisionId");
export type RecipeRevisionId = typeof RecipeRevisionId.Type;
export const PortRangeId = id("rng", "PortRangeId");
export type PortRangeId = typeof PortRangeId.Type;
export const RoleId = id("rol", "RoleId");
export type RoleId = typeof RoleId.Type;
export const RunId = id("run", "RunId");
export type RunId = typeof RunId.Type;
export const SystemBackupId = id("sbk", "SystemBackupId");
export type SystemBackupId = typeof SystemBackupId.Type;
export const SecretVersionId = id("scv", "SecretVersionId");
export type SecretVersionId = typeof SecretVersionId.Type;
export const SessionId = id("ses", "SessionId");
export type SessionId = typeof SessionId.Type;
export const ShareId = id("shr", "ShareId");
export type ShareId = typeof ShareId.Type;
export const SpecId = id("spc", "SpecId");
export type SpecId = typeof SpecId.Type;
export const TokenId = id("tok", "TokenId");
export type TokenId = typeof TokenId.Type;
export const UnitId = id("unt", "UnitId");
export type UnitId = typeof UnitId.Type;
export const UploadId = id("upl", "UploadId");
export type UploadId = typeof UploadId.Type;
export const AllocationId = id("val", "AllocationId");
export type AllocationId = typeof AllocationId.Type;
export const VariableId = id("var", "VariableId");
export type VariableId = typeof VariableId.Type;
export const VolumeId = id("vol", "VolumeId");
export type VolumeId = typeof VolumeId.Type;

const idSchemas = {
  alr: AlertId,
  aud: HistoryEntryId,
  bak: BackupId,
  bld: BuildId,
  bpl: BackupPolicyId,
  dnr: DnsRecordId,
  dom: DomainClaimId,
  ins: InstallationId,
  int: IntegrationId,
  inv: InviteId,
  mem: MembershipId,
  mfl: ManagedFileId,
  op: OperationId,
  org: OrgId,
  per: PersonId,
  prj: ProjectId,
  prt: PortId,
  rcp: RecipeId,
  rcv: RecipeRevisionId,
  rng: PortRangeId,
  rol: RoleId,
  run: RunId,
  sbk: SystemBackupId,
  scv: SecretVersionId,
  ses: SessionId,
  shr: ShareId,
  spc: SpecId,
  tok: TokenId,
  unt: UnitId,
  upl: UploadId,
  val: AllocationId,
  var: VariableId,
  vol: VolumeId,
} as const satisfies { readonly [P in IdPrefixes.Prefix]: unknown };

export type Prefix = IdPrefixes.Prefix;
export type Id<P extends Prefix> = (typeof idSchemas)[P]["Type"];

export const prefixes = Record.keys(idSchemas);

/** Matches any entity ID prefix for fields that reference multiple resource kinds. */
export const AnyId = Schema.String.check(
  Schema.isPattern(
    new RegExp(
      `^(?:ins_${LONG_SUFFIX_PATTERN}|(?:${Arr.join(
        Arr.filter(prefixes, (prefix) => prefix !== "ins"),
        "|",
      )})_${SUFFIX_PATTERN})$`,
      "u",
    ),
  ),
).annotate({ identifier: "AnyId" });
export type AnyId = typeof AnyId.Type;

/** IDs that name things outside the database, which no counter keeps apart across nodes or rollbacks. */
type Random = "ins" | "sbk";

/** What `make` puts after the prefix. */
export type Minter = Effect.Effect<string>;

const notReady: Minter = Effect.die(
  "An entity ID was minted before the ID counter was ready: a process that makes entities opens the node's counter, or a counter of its own, first",
);

let base: Minter = notReady;
/** Scoped minters, newest last: `make` uses the newest, whatever order their scopes close in. */
const scoped: Array<Minter> = [];

const current = () => scoped.at(-1) ?? base;

/**
 * Sets what `make` mints with, process-wide, under any scoped one: tests, and processes with no
 * node store, set `counted(inMemory())` before they mint.
 */
export const mintWith = (next: Minter): void => {
  base = next;
};

/** Mints with `next` for the scope: how the node puts its counter behind `make`. */
export const minting = (next: Minter) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      // A fresh wrapper per scope, so closing one never removes another of the same minter.
      const own: Minter = Effect.suspend(() => next);
      scoped.push(own);
      return own;
    }),
    (own) =>
      Effect.sync(() => {
        const index = scoped.lastIndexOf(own);
        if (index >= 0) scoped.splice(index, 1);
      }),
  ).pipe(Effect.asVoid);

/** A source of counter values, each handed out once, and the salt of the installation they mint for. */
export interface Counter {
  readonly next: Effect.Effect<number>;
  readonly salt: ShortIds.Salt;
}

/** Mints `counter`'s values as short suffixes. */
export const counted = (counter: Counter): Minter =>
  Effect.map(counter.next, (value) => ShortIds.suffixOf(value, counter.salt));

/**
 * A counter that lives and dies with the process, from a random start and salt: for what has no
 * node store, such as tests and `alloco recipe test`. Two of them repeat an ID only by chance.
 */
export const inMemory = (start?: number): Counter => {
  const random = crypto.getRandomValues(new Uint8Array(12));
  let next = start ?? toNumber(random.subarray(8, 12)) % 2 ** 30;
  return { next: Effect.sync(() => next++), salt: ShortIds.saltOf(random.subarray(0, 8)) };
};

/** An entity ID. It says nothing of when it was made: order by a timestamp or a sequence. */
export const make = Effect.fn("Ids.make")(function* <P extends Exclude<Prefix, Random>>(
  prefix: P,
): Effect.fn.Return<Id<P>> {
  return idSchemas[prefix].make(`${prefix}_${yield* current()}`);
});

/** A long random ID for what lives outside the database: an installation, a system backup. */
export const random = Effect.fn("Ids.random")(function* <P extends Random>(
  prefix: P,
): Effect.fn.Return<Id<P>> {
  return idSchemas[prefix].make(`${prefix}_${yield* unprefixed()}`);
});

/** Random lowercase Crockford digits that keep a name outside the database apart from its reuse. */
export const nonce = Effect.sync(() =>
  digits(toNumber(crypto.getRandomValues(new Uint8Array(5))), 8),
);
