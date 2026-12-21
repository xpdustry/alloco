import type { LucideIcon } from "lucide-react";

export interface Option {
  readonly value: string;
  readonly label: string;
  readonly icon?: LucideIcon;
  /** The name of the person the option stands for, shown with their face. */
  readonly person?: string;
  readonly disabled?: boolean | undefined;
}

export interface OptionGroup {
  readonly group: string;
  readonly options: ReadonlyArray<Option>;
}

export type Options = ReadonlyArray<Option | OptionGroup>;

export const leavesOf = (options: Options): ReadonlyArray<Option> =>
  options.flatMap((each) => ("group" in each ? each.options : [each]));

/**
 * Text to choose as its label. Spaces the page would swallow, at an end or several in a row, are
 * shown in quotes: without them "a" and " a" look the same, and " " looks like nothing.
 */
export const exactLabel = (text: string) =>
  text === text.trim().replace(/\s+/gu, " ") && !text.startsWith('"')
    ? text
    : JSON.stringify(text)
        // Another kind of space than the usual one is spelled out: they look the same.
        .replace(/[^\S ]/gu, (space) => `\\u${space.charCodeAt(0).toString(16).padStart(4, "0")}`)
        .replaceAll(" ", "\u00a0");
