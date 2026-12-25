import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Schema from "effect/Schema";

export const BRIDGE_PREFIX = "ab-";
const VETH_PREFIX = "av-";
export const CONTAINER_INTERFACE = "eth0";

/** `IFNAMSIZ` is 16 bytes with the final NUL. */
const MAX_LENGTH = 15;

const interfaceName = (prefix: string) =>
  Schema.String.check(
    Schema.isPattern(new RegExp(`^${prefix}[0-9a-f]{${MAX_LENGTH - prefix.length}}$`, "u")),
  );

export const BridgeName = interfaceName(BRIDGE_PREFIX).pipe(Schema.brand("BridgeName"));
export type BridgeName = typeof BridgeName.Type;
export const VethName = interfaceName(VETH_PREFIX).pipe(Schema.brand("VethName"));
export type VethName = typeof VethName.Type;

const hashed = (prefix: string, installation: string, key: string) =>
  `${prefix}${Crypto.sha256Hex(`${installation}\0${key}`).slice(0, MAX_LENGTH - prefix.length)}`;

/** Tells apart the installations of one host, such as a node and a recipe test beside it. */
const tagOf = (installation: string) => Crypto.sha256Hex(installation).slice(0, 4);

/** What the names of an installation's bridges start with, and no other installation's. */
export const bridgePrefixOf = (installation: string) => `${BRIDGE_PREFIX}${tagOf(installation)}`;

export const tableOf = (installation: string) => `alloco_${tagOf(installation)}`;

export const bridgeOf = (installation: string, network: string): BridgeName =>
  BridgeName.make(hashed(bridgePrefixOf(installation), installation, network));

export const vethOf = (installation: string, container: string): VethName =>
  VethName.make(hashed(VETH_PREFIX, installation, container));

export const ownerAlias = (installation: string) => `alloco:${installation}`;
