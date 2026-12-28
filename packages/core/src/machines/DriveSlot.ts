import * as Machine from "./Machine.ts";

const free = { to: "idle" } as const;
const run = { to: "running" } as const;
const stale = { stay: "the driver already left" } as const;

const DriveSlot = Machine.define({
  id: "DriveSlot",
  initial: "idle",
  states: {
    idle: { data: {}, about: "No driver owns this key.", waits: "a claim" },
    running: { data: {}, about: "One driver owns this key.", waits: "the pass to finish" },
    queued: { data: {}, about: "The same driver owes another pass.", waits: "the pass to finish" },
  },
  signals: { Claim: {}, Settle: {}, Interrupt: {} },
  on: {
    idle: { Claim: run, Settle: stale, Interrupt: stale },
    running: { Claim: { to: "queued" }, Settle: free, Interrupt: free },
    queued: { Claim: { stay: "one more pass covers every claim" }, Settle: run, Interrupt: free },
  },
});

type Signal = Machine.Signal<typeof DriveSlot>["_tag"];
export interface Slot<Token> {
  readonly _tag: Exclude<Machine.State<typeof DriveSlot>["_tag"], "idle">;
  readonly token: Token;
}

export const after = <Token>(current: Slot<Token> | undefined, signal: Signal, token: Token) => {
  if (signal !== "Claim" && current !== undefined && current.token !== token) {
    return { slot: current, drive: false };
  }
  const { _tag } = DriveSlot.transition(current ?? { _tag: "idle" }, { _tag: signal, at: 0 });
  return {
    slot: _tag === "idle" ? undefined : { _tag, token: current?.token ?? token },
    drive: _tag === "running",
  };
};

export const make = <Key>() => {
  const slots = new Map<Key, Slot<symbol>>();
  return (key: Key, signal: Signal, token: symbol) => {
    const { slot, drive } = after(slots.get(key), signal, token);
    if (slot === undefined) slots.delete(key);
    else slots.set(key, slot);
    return drive;
  };
};
