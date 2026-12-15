import type { Schemas } from "../api/client.ts";
import { stripAnsi } from "./ansi.ts";

export type LogEntry = Schemas["ConsoleLine"] | Schemas["BuildLogEntry"];

export interface Match {
  readonly seq: number;
  readonly from: number;
  readonly to: number;
}

// A broad search like "a" must not create one DOM node for every hit in a 2 MiB buffer.
const LIMIT = 1000;
const plain = new WeakMap<LogEntry, string>();

const visibleText = (line: LogEntry) => {
  const cached = plain.get(line);
  if (cached !== undefined) return cached;
  const text = stripAnsi(line.text);
  plain.set(line, text);
  return text;
};

/** Copy the same plain text Find uses, including the console's input prompt. */
export const logsText = (lines: ReadonlyArray<LogEntry>): string =>
  lines
    .map((line) =>
      "stream" in line && line.stream === "stdin" ? `> ${visibleText(line)}` : visibleText(line),
    )
    .join("\n");

export const findLogs = (lines: ReadonlyArray<LogEntry>, query: string) => {
  const hits: Match[] = [];
  const byLine = new Map<number, ReadonlyArray<Match>>();
  if (!query) return { hits, byLine, more: false };
  // Match the displayed text once, even when a colour change splits a word.
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "giu");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line === undefined) continue;
    const matches: Match[] = [];
    for (const match of visibleText(line).matchAll(pattern)) {
      matches.push({ seq: line.seq, from: match.index, to: match.index + match[0].length });
    }
    if (matches.length === 0) continue;
    const count = LIMIT - hits.length;
    const kept = matches.length > count ? matches.slice(-count) : matches;
    if (count > 0) {
      byLine.set(line.seq, kept);
      for (let j = kept.length - 1; j >= 0; j--) {
        const match = kept[j];
        if (match !== undefined) hits.push(match);
      }
    }
    if (matches.length > count) return { hits: hits.reverse(), byLine, more: true };
  }
  return { hits: hits.reverse(), byLine, more: false };
};

export const indexOfMatch = (hits: ReadonlyArray<Match>, selected: Match | undefined) => {
  if (!selected) return hits.length - 1;
  // A busy feed can evict the selected match. Stay at the nearest retained position.
  const index = hits.findIndex(
    (hit) => hit.seq > selected.seq || (hit.seq === selected.seq && hit.from >= selected.from),
  );
  return index < 0 ? hits.length - 1 : index;
};
