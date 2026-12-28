import type { Gateway } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Str from "effect/String";

import type * as CrowdSec from "./CrowdSec.ts";

export interface GatewayStatus {
  readonly desiredRevision: number | null;
  readonly desiredHash: string | null;
  readonly appliedRevision: number | null;
  readonly appliedHash: string | null;
  readonly checkedAt: number | null;
  readonly lastAppliedAt: number | null;
  /** Credentials are scrubbed from `detail`. */
  readonly lastError: {
    readonly tag: string;
    readonly detail: string;
    readonly at: number;
  } | null;
  /** The CrowdSec in the last config Caddy took. */
  readonly crowdsec: CrowdSec.Stored | null;
  /** Why Caddy runs the config without CrowdSec, and for which key it refused the one with it. */
  readonly crowdsecRefused: {
    readonly url: string;
    readonly key: string;
    readonly detail: string;
    readonly at: number;
  } | null;
  /** Consecutive failed passes, refusals included. */
  readonly failures: number;
  /** Since when no pass has had an answer. */
  readonly unreachableSince: number | null;
  /** Since when every pass has had an answer. */
  readonly answeringSince: number | null;
  /** What nobody else gets until Caddy has let go of it. */
  readonly fenced: { readonly addresses: number; readonly hostnames: number };
}

export const NOTHING_SEEN: GatewayStatus = {
  desiredRevision: null,
  desiredHash: null,
  appliedRevision: null,
  appliedHash: null,
  checkedAt: null,
  lastAppliedAt: null,
  lastError: null,
  crowdsec: null,
  crowdsecRefused: null,
  failures: 0,
  unreachableSince: null,
  answeringSince: null,
  fenced: { addresses: 0, hostnames: 0 },
};

export const stateOf = (status: GatewayStatus): Gateway.GatewayState => {
  if (status.unreachableSince !== null) return "unreachable";
  if (status.desiredHash !== null && status.appliedHash === status.desiredHash) return "synced";
  return status.lastError?.tag === "CaddyRejected" ? "rejected" : "pending";
};

/** Caddy may repeat parts of a rejected config, secrets included, in its error. */
export const scrub = (detail: string, secrets: ReadonlyArray<string>) =>
  Arr.reduce(
    // Longest first, or a secret holding another would leave its tail behind.
    Arr.sort(secrets, Order.flip(Order.mapInput(Order.Number, Str.length))),
    detail,
    (text, secret) => (secret === "" ? text : text.replaceAll(secret, "‹redacted›")),
  );
