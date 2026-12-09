import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

import type * as IdPrefixes from "./pure/IdPrefixes.ts";

// ES2025 lib omits Web Crypto's global typing.
declare const crypto: { getRandomValues<T extends Uint8Array<ArrayBuffer>>(array: T): T };

// TypeID suffix: a UUIDv7 in lowercase Crockford base32, 26 digits holding 2 zero pad bits and
// 128 UUID bits, so its first 10 digits are exactly the 48-bit millisecond timestamp.
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

export const SUFFIX_PATTERN = "[0-7][0-9a-hjkmnp-tv-z]{25}";
const SUFFIX = new RegExp(`^${SUFFIX_PATTERN}$`, "u");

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

export const unixMillisOf = (id: string): number | undefined => {
  const suffix = id.slice(-26);
  return SUFFIX.test(suffix)
    ? Array.from(suffix.slice(0, 10)).reduce(
        (millis, digit) => millis * 32 + ALPHABET.indexOf(digit),
        0,
      )
    : undefined;
};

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
) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^${prefix}_${SUFFIX_PATTERN}$`, "u")))
    .pipe(Schema.brand<Name>(name))
    .annotate({ identifier: name });

export const AllowanceId = id("als", "AllowanceId");
export type AllowanceId = typeof AllowanceId.Type;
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
export const InstallationId = id("ins", "InstallationId");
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
export const RequestId = id("req", "RequestId");
export type RequestId = typeof RequestId.Type;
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
  als: AllowanceId,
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
  req: RequestId,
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
  Schema.isPattern(new RegExp(`^(?:${Arr.join(prefixes, "|")})_${SUFFIX_PATTERN}$`, "u")),
).annotate({ identifier: "AnyId" });
export type AnyId = typeof AnyId.Type;

export const make = Effect.fn("Ids.make")(function* <P extends Prefix>(
  prefix: P,
): Effect.fn.Return<Id<P>> {
  return idSchemas[prefix].make(`${prefix}_${yield* unprefixed()}`);
});
