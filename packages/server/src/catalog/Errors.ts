import * as Schema from "effect/Schema";

/** Transient DNS resolver failure (excluding NXDOMAIN/NODATA). */
export class DnsLookupFailed extends Schema.TaggedError<DnsLookupFailed>()("DnsLookupFailed", {
  hostname: Schema.String,
  detail: Schema.String,
}) {}
