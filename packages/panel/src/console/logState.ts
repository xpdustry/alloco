import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { VirtualListScrollTarget, VirtualListScrollTo } from "effect/ui/kit";

import { followChoice, KeepChoice } from "../browser/localChoices.ts";
import { findLogs, indexOfMatch, type LogEntry } from "./logSearch.ts";

const WRAP = "alloco_console_wrap";
const STAMPS = "alloco_console_timestamps";

export const LogAction = UiSchema.TaggedEnum({
  ReadWrap: { value: Schema.NullOr(Schema.String) },
  ReadStamps: { value: Schema.NullOr(Schema.String) },
  ToggledWrap: {},
  ToggledStamps: {},
  OpenedFind: {},
  ClosedFind: {},
  UpdatedQuery: { query: Schema.String },
  Stepped: { step: Schema.Literals([-1, 1]) },
  Scrolled: { atEnd: Schema.Boolean, nearStart: Schema.Boolean, height: Schema.Finite },
  ToggledFollow: {},
  AskedLatest: {},
});
export type LogAction = typeof LogAction.Type;

export const LogState = Schema.Struct({
  wrap: Schema.Boolean,
  stamps: Schema.Boolean,
  /** Null while Find is closed. */
  query: Schema.NullOr(Schema.String),
  selected: Schema.NullOr(
    Schema.Struct({ seq: Schema.Finite, from: Schema.Finite, to: Schema.Finite }),
  ),
  follow: Schema.Boolean,
  atEnd: Schema.Boolean,
  nearStart: Schema.Boolean,
  height: Schema.NullOr(Schema.Finite),
  scroll: VirtualListScrollTo,
});
export type LogState = typeof LogState.Type;

export const initialLog: LogState = {
  wrap: false,
  stamps: true,
  query: null,
  selected: null,
  follow: true,
  atEnd: true,
  nearStart: false,
  height: null,
  scroll: { target: VirtualListScrollTarget.End(), id: 0 },
};

/** Both choices apply to every log this browser shows. */
export const followLogLook = <M>(on: (action: LogAction) => M) => [
  followChoice(WRAP, (value) => on(LogAction.ReadWrap({ value }))),
  followChoice(STAMPS, (value) => on(LogAction.ReadStamps({ value }))),
];

const flag = (on: boolean) => (on ? "on" : "off");

/** What to remember after an action, or null when it changed no choice. */
export const keepLogLook = ({ wrap, stamps }: LogState, { _tag }: LogAction) => {
  if (_tag === "ToggledWrap") return KeepChoice.make({ key: WRAP, value: flag(wrap) });
  if (_tag === "ToggledStamps") return KeepChoice.make({ key: STAMPS, value: flag(stamps) });
  return null;
};

type Found = ReturnType<typeof findLogs>;

const latest = new WeakMap<
  ReadonlyArray<LogEntry>,
  { readonly query: string; readonly found: Found }
>();

const find = (lines: ReadonlyArray<LogEntry>, query: string | null): Found => {
  const known = latest.get(lines);
  if (known !== undefined && known.query === (query ?? "")) return known.found;
  const found = findLogs(lines, query ?? "");
  latest.set(lines, { query: query ?? "", found });
  return found;
};

const captionOf = (total: number, current: number, more: boolean) => {
  if (total === 0) return "No matches";
  return `${current} / ${total}${more ? "+" : ""}`;
};

export const searchOf = (lines: ReadonlyArray<LogEntry>, { query, selected }: LogState) => {
  const { hits, byLine, more } = find(lines, query);
  const index = indexOfMatch(hits, selected ?? undefined);
  return {
    hits,
    byLine,
    index,
    current: hits[index],
    caption: query === null || query === "" ? null : captionOf(hits.length, index + 1, more),
  };
};

const scrollTo = (state: LogState, target: VirtualListScrollTarget): VirtualListScrollTo => ({
  target,
  align: "center",
  id: (typeof state.scroll.id === "number" ? state.scroll.id : 0) + 1,
});

const toEnd = (state: LogState): LogState => ({
  ...state,
  follow: true,
  scroll: scrollTo(state, VirtualListScrollTarget.End()),
});

const select = (state: LogState, lines: ReadonlyArray<LogEntry>, step: number): LogState => {
  const { hits, index } = searchOf(lines, state);
  const hit = hits[(index + step + hits.length) % hits.length];
  return hit === undefined
    ? { ...state, selected: null }
    : {
        ...state,
        selected: hit,
        scroll: scrollTo(state, VirtualListScrollTarget.Key({ key: `${hit.seq}` })),
      };
};

/** Whether the newest line leads the view. A search moves the view itself. */
export const isTailing = ({ follow, selected }: LogState) => follow && selected === null;

const chosen = (value: string | null, otherwise: boolean) =>
  value === null ? otherwise : value === "on";

export const applyLog = (
  state: LogState,
  action: LogAction,
  lines: ReadonlyArray<LogEntry>,
): LogState =>
  LogAction.match(action, {
    ReadWrap: ({ value }) => ({ ...state, wrap: chosen(value, state.wrap) }),
    ReadStamps: ({ value }) => ({ ...state, stamps: chosen(value, state.stamps) }),
    ToggledWrap: () => ({ ...state, wrap: !state.wrap }),
    ToggledStamps: () => ({ ...state, stamps: !state.stamps }),
    OpenedFind: () => ({ ...state, query: state.query ?? "" }),
    ClosedFind: () => {
      const closed = { ...state, query: null, selected: null };
      return state.follow ? toEnd(closed) : closed;
    },
    UpdatedQuery: ({ query }) => select({ ...state, query, selected: null }, lines, 0),
    Stepped: ({ step }) => select(state, lines, step),
    // A search moves the view itself, and a viewport resize (such as opening a mobile keyboard)
    // shrinks the list without user scroll; keep following the newest lines in both cases.
    Scrolled: ({ atEnd, nearStart, height }) => {
      const resized = state.height !== null && Math.abs(height - state.height) > 1;
      if (state.selected !== null) return { ...state, atEnd, nearStart, height };
      if (state.follow && !atEnd && resized) {
        return toEnd({ ...state, atEnd: true, nearStart: false, height });
      }
      return { ...state, atEnd, nearStart, height, follow: atEnd };
    },
    ToggledFollow: () => (state.follow ? { ...state, follow: false } : toEnd(state)),
    AskedLatest: () => toEnd(state),
  });
