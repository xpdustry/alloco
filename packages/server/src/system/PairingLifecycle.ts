import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Schema from "effect/Schema";

const open = { expiresAt: Schema.Int };
const deadline = ({ expiresAt }: { readonly expiresAt: number }) => ({ expiresAt });
const close = { to: "closed", data: deadline } as const;
const expire = [
  {
    if: "deadline reached",
    when: (state: { readonly expiresAt: number }, event: { readonly at: number }) =>
      state.expiresAt <= event.at,
    ...close,
  },
  { stay: "still in time" },
] as const;
const unavailable = { stay: "the code is no longer waiting" } as const;
const busy = { stay: "approval has reserved the code and the poll key" } as const;
const decided = {
  Approve: unavailable,
  Deny: unavailable,
  Failed: unavailable,
  Minted: unavailable,
  Expire: expire,
  Poll: close,
};

const Pairing = Machine.define({
  id: "Pairing",
  initial: "pending",
  states: {
    pending: { data: open, about: "waiting for a decision", waits: "approval or denial" },
    minting: { data: open, about: "approval reserved the code", waits: "token transaction" },
    approved: { data: open, about: "token ready", waits: "collection or expiry" },
    denied: { data: open, about: "request refused", waits: "collection or expiry" },
    closed: { data: open, about: "poll key consumed or expired", final: true },
  },
  signals: {
    Approve: {},
    Deny: {},
    Minted: { at: Schema.Int },
    Failed: {},
    Poll: {},
    Expire: { at: Schema.Int },
  },
  on: {
    pending: {
      Approve: { to: "minting", data: deadline },
      Deny: { to: "denied", data: deadline },
      Failed: unavailable,
      Minted: unavailable,
      Expire: expire,
      Poll: { stay: "no decision yet" },
    },
    minting: {
      Approve: busy,
      Deny: busy,
      Poll: busy,
      Expire: busy,
      Failed: { to: "pending", data: deadline },
      Minted: {
        to: "approved",
        data: ({ expiresAt }, event) => ({
          expiresAt: Math.max(expiresAt, event.at + 60_000),
        }),
      },
    },
    approved: decided,
    denied: decided,
    closed: { ...decided, Poll: unavailable, Expire: unavailable },
  },
});
export type State = Machine.State<typeof Pairing>;
export const next = Pairing.transition;
