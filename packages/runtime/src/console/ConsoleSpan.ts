import * as Machine from "@alloco/core/machines/Machine.ts";

const closing = { to: "closing" } as const;
const drained = { to: "drained" } as const;
const occupied = { impossible: "close the previous attach before reopening its span" } as const;
const finished = { stay: "the final line bounds were already published" } as const;

const Span = Machine.define({
  id: "ConsoleSpan",
  initial: "drained",
  states: {
    reading: { data: {}, about: "stdin is open", waits: "stream end or detach" },
    closing: { data: {}, about: "only buffered output remains", waits: "final line flush" },
    drained: { data: {}, about: "line bounds are known", waits: "reattach" },
  },
  signals: { Open: {}, Close: {}, Drain: {} },
  on: {
    reading: { Open: occupied, Close: closing, Drain: drained },
    closing: { Open: occupied, Close: { stay: "already flushing" }, Drain: drained },
    drained: { Open: { to: "reading" }, Close: finished, Drain: finished },
  },
});

export type Phase = Machine.State<typeof Span>["_tag"];

export const after = (phase: Phase, signal: Machine.Signal<typeof Span>["_tag"]) =>
  Span.transition({ _tag: phase }, { _tag: signal, at: 0 })._tag;
