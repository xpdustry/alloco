import { Catalog } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { IconName } from "../ui/Icons.ts";

const ItemMark = Schema.Union([
  Schema.Struct({ unit: Catalog.Unit, icon: Schema.NullOr(Schema.String) }),
  Schema.Struct({ project: Catalog.Project }),
]);

export const CommandPaletteItem = Schema.Struct({
  id: Schema.String,
  group: Schema.String,
  label: Schema.String,
  /** A key someone types, such as a variable's name. */
  code: Schema.optionalKey(Schema.Boolean),
  icon: Schema.optionalKey(IconName),
  /** Drawn instead of `icon`. */
  mark: Schema.optionalKey(ItemMark),
  disabled: Schema.optionalKey(Schema.Boolean),
  /** Under the label. */
  below: Schema.optionalKey(Schema.Array(Schema.String)),
  belowCode: Schema.optionalKey(Schema.Boolean),
  /** At the end of the row. */
  detail: Schema.optionalKey(Schema.String),
  /** Colours `detail`, such as whose settings a page has. */
  detailTone: Schema.optionalKey(Schema.String),
  badge: Schema.optionalKey(Schema.String),
  keywords: Schema.optionalKey(Schema.String),
});
export type CommandPaletteItem = typeof CommandPaletteItem.Type;

export const FailedRead = Schema.Struct({
  title: Schema.String,
  error: Schema.Unknown,
  pending: Schema.Boolean,
});
type FailedRead = typeof FailedRead.Type;
