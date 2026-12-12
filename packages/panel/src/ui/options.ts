import type { LucideIcon } from "lucide-react";

export interface Option {
  readonly value: string;
  readonly label: string;
  readonly icon?: LucideIcon;
  readonly disabled?: boolean | undefined;
}

export interface OptionGroup {
  readonly group: string;
  readonly options: ReadonlyArray<Option>;
}

export type Options = ReadonlyArray<Option | OptionGroup>;

export const leavesOf = (options: Options): ReadonlyArray<Option> =>
  options.flatMap((each) => ("group" in each ? each.options : [each]));
