/** Shared scalar wire schemas, each named once so OpenAPI emits a single `$ref`. */
import * as Schema from "effect/Schema";

export const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
  identifier: "Revision",
  description: "Bumped by every change; send it back to refuse a change to a stale copy.",
});

export const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })).annotate({
  identifier: "Port",
});

export const Name = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(64)).annotate({
  identifier: "Name",
});

export const OctalFileMode = Schema.String.check(Schema.isPattern(/^0[0-7]{3}$/u)).annotate({
  identifier: "OctalFileMode",
  description: 'Permission bits as a quoted four-digit octal string, such as `"0644"`.',
});
