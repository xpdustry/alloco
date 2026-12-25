import { Terminal } from "@alloco/contract";
import * as Anser from "anser";

import { cn } from "../ui/cn.ts";

const ESC = "\u001b";

// ANSI yellow is the program's own terminal colour, not a warning the panel raises.
/* oxlint-disable alloco/panel-tone */
const FOREGROUNDS: ReadonlyMap<string, string> = new Map([
  ["ansi-black", "text-stone-500"],
  ["ansi-red", "text-red-400"],
  ["ansi-green", "text-green-400"],
  ["ansi-yellow", "text-yellow-300"],
  ["ansi-blue", "text-blue-400"],
  ["ansi-magenta", "text-fuchsia-400"],
  ["ansi-cyan", "text-cyan-300"],
  ["ansi-white", "text-stone-200"],
  ["ansi-bright-black", "text-stone-400"],
  ["ansi-bright-red", "text-red-300"],
  ["ansi-bright-green", "text-green-300"],
  ["ansi-bright-yellow", "text-yellow-200"],
  ["ansi-bright-blue", "text-blue-300"],
  ["ansi-bright-magenta", "text-fuchsia-300"],
  ["ansi-bright-cyan", "text-cyan-200"],
  ["ansi-bright-white", "text-white"],
]);

const BACKGROUNDS: ReadonlyMap<string, string> = new Map([
  ["ansi-black", "bg-stone-800"],
  ["ansi-red", "bg-red-500/30"],
  ["ansi-green", "bg-green-500/30"],
  ["ansi-yellow", "bg-yellow-500/30"],
  ["ansi-blue", "bg-blue-500/30"],
  ["ansi-magenta", "bg-fuchsia-500/30"],
  ["ansi-cyan", "bg-cyan-500/30"],
  ["ansi-white", "bg-stone-500/40"],
  ["ansi-bright-black", "bg-stone-700"],
  ["ansi-bright-red", "bg-red-400/40"],
  ["ansi-bright-green", "bg-green-400/40"],
  ["ansi-bright-yellow", "bg-yellow-400/40"],
  ["ansi-bright-blue", "bg-blue-400/40"],
  ["ansi-bright-magenta", "bg-fuchsia-400/40"],
  ["ansi-bright-cyan", "bg-cyan-400/40"],
  ["ansi-bright-white", "bg-stone-400/50"],
]);
/* oxlint-enable alloco/panel-tone */

const DECORATIONS: ReadonlyMap<string, string> = new Map([
  ["bold", "font-bold"],
  ["dim", "opacity-60"],
  ["italic", "italic"],
  ["underline", "underline"],
  ["strikethrough", "line-through"],
  ["hidden", "invisible"],
]);

/** Combines underline and line-through because Tailwind's separate utilities overwrite text-decoration-line. */
const UNDERLINE_STRIKE = "[text-decoration-line:underline_line-through]";

const level = (step: number) => (step === 0 ? 0 : 55 + step * 40);

const paletteRgb = (index: number): string => {
  if (index >= 232) {
    const grey = 8 + (index - 232) * 10;
    return `rgb(${grey}, ${grey}, ${grey})`;
  }
  const cube = index - 16;
  return `rgb(${level(Math.floor(cube / 36))}, ${level(Math.floor(cube / 6) % 6)}, ${level(cube % 6)})`;
};

const PALETTE = /^ansi-palette-(\d{1,3})$/u;

type Paint = { readonly className: string } | { readonly color: string } | null;

const paintOf = (
  name: string | null,
  truecolor: string | null,
  classes: ReadonlyMap<string, string>,
): Paint => {
  if (name === null) return null;
  if (name === "ansi-truecolor") return truecolor === null ? null : { color: `rgb(${truecolor})` };
  const palette = PALETTE.exec(name)?.[1];
  if (palette !== undefined) return { color: paletteRgb(Number(palette)) };
  const className = classes.get(name);
  return className === undefined ? null : { className };
};

interface AnsiStyle {
  readonly color?: string;
  readonly backgroundColor?: string;
}

export interface AnsiSpan {
  readonly text: string;
  readonly className: string;
  readonly style: AnsiStyle | undefined;
}

const decorationClasses = (decorations: ReadonlyArray<string>) => {
  const both = decorations.includes("underline") && decorations.includes("strikethrough");
  return [
    ...decorations
      .filter((each) => !both || (each !== "underline" && each !== "strikethrough"))
      .map((each) => DECORATIONS.get(each)),
    both ? UNDERLINE_STRIKE : undefined,
  ];
};

const spanOf = (entry: Anser.AnserJsonEntry): AnsiSpan => {
  const fg = paintOf(entry.fg, entry.fg_truecolor, FOREGROUNDS);
  const bg = paintOf(entry.bg, entry.bg_truecolor, BACKGROUNDS);
  const style: AnsiStyle = {
    ...(fg !== null && "color" in fg ? { color: fg.color } : {}),
    ...(bg !== null && "color" in bg ? { backgroundColor: bg.color } : {}),
  };
  return {
    text: entry.content,
    className: cn(
      fg !== null && "className" in fg && fg.className,
      bg !== null && "className" in bg && bg.className,
      ...decorationClasses(entry.decorations),
    ),
    style: Object.keys(style).length === 0 ? undefined : style,
  };
};

/** Parses SGR sequences into styled text runs and strips all other ANSI escapes (matching server Terminal.keepStyles) without producing HTML. */
export const ansiSpans = (line: string): ReadonlyArray<AnsiSpan> => {
  const text = Terminal.keepStyles(line);
  if (!text.includes(ESC)) return [{ text, className: "", style: undefined }];
  return Anser.default
    .ansiToJson(text, { use_classes: true, remove_empty: true })
    .map(spanOf)
    .filter((span) => span.text !== "");
};

export const stripAnsi = (text: string): string =>
  ansiSpans(text)
    .map((span) => span.text)
    .join("");
