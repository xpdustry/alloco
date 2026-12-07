export interface Option {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean | undefined;
}

export interface OptionGroup {
  readonly group: string;
  readonly options: ReadonlyArray<Option>;
}

export type Options = ReadonlyArray<Option | OptionGroup>;

export const leavesOf = (options: Options): ReadonlyArray<Option> =>
  options.flatMap((each) => ("group" in each ? each.options : [each]));

/** Looks up the label for value explicitly because Base UI treats "" as unset and would render its placeholder instead. */
export const labelOf = (options: Options, value: string): string | undefined =>
  leavesOf(options).find((each) => each.value === value)?.label;
