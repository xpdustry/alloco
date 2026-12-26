import * as Schema from "effect/Schema";

import * as Machine from "./Machine.ts";

const door = Machine.question("door", { Open: {}, Shut: { by: Schema.String } });

/** A door that is tried until it opens, three times at most, then waits for a hard knock. */
export const Latch = Machine.define({
  id: "Latch",
  initial: "Trying",
  states: {
    Trying: {
      data: { tries: Schema.Int, until: Schema.Int },
      about: "the door is being tried",
      asks: door,
      until: "until",
    },
    Waiting: { data: { why: Schema.String }, about: "someone must come", waits: "a person" },
    Opened: { data: { tries: Schema.Int }, about: "the door was seen open", final: true },
  },
  signals: { Knock: { times: Schema.Int } },
  facts: { tried: (state) => state._tag !== "Trying" || state.tries > 0 },
  on: {
    Trying: {
      Knock: { stay: "it is being tried already" },
      Open: { to: "Opened", data: (state) => ({ tries: state.tries + 1 }) },
      Shut: [
        {
          if: "tried three times",
          when: (state) => state.tries >= 2,
          to: "Waiting",
          data: (_, event) => ({ why: `shut by ${event.by}` }),
        },
        { to: "Trying", data: (state) => ({ ...state, tries: state.tries + 1 }) },
      ],
      Unknown: { stay: "one look that went unanswered says nothing about the door" },
      Deadline: { to: "Waiting", data: (state) => ({ ...state, why: "nobody answered in time" }) },
    },
    Waiting: {
      Knock: [
        {
          if: "knocked hard",
          when: (_, event) => event.times > 2,
          to: "Trying",
          data: (_, event) => ({ tries: 1, until: event.at + 10 }),
        },
        { stay: "too soft to hear" },
      ],
    },
    Opened: { Knock: { impossible: "nobody knocks on an open door" } },
  },
});

const fetch = Machine.question("fetch", { Fetched: {}, Missing: {} });
const write = Machine.question("write", { Written: {}, Refused: { mutated: Schema.Boolean } });
const look = Machine.question("look", { Whole: {}, Partial: {} });
const going = { stay: "it has not failed" } as const;
const ended = { stay: "there is nothing to retry" } as const;

/**
 * Replaces a volume with an archive. `trusting` takes the last attempt's "I changed nothing" for
 * the whole restore's: the mistake of `ReplaceStep`, for the tests to find. `facts` states that a
 * volume once written to never counts as untouched again.
 */
export const restore = (trusting: boolean, facts: boolean) =>
  Machine.define({
    id: "Restore",
    initial: "Fetching",
    states: {
      Fetching: { data: {}, about: "the volume is as it was", asks: fetch },
      Writing: { data: {}, about: "the volume may hold part of the archive", asks: write },
      Looking: { data: {}, about: "the volume may hold part of the archive", asks: look },
      Broken: { data: {}, about: "the volume holds part of the archive", waits: "a retry" },
      Untouched: { data: {}, about: "the volume is as it was", final: true },
      Restored: { data: {}, about: "the volume holds the archive", final: true },
    },
    signals: { Retry: {} },
    facts: {
      touched: (state) => facts && state._tag !== "Fetching" && state._tag !== "Untouched",
    },
    on: {
      Fetching: {
        Retry: going,
        Fetched: { to: "Writing" },
        Missing: { to: "Untouched" },
        Unknown: { stay: "fetching again changes nothing" },
      },
      Writing: {
        Retry: going,
        Written: { to: "Restored" },
        Refused: trusting
          ? [
              {
                if: "the attempt changed nothing",
                when: (_, event) => !event.mutated,
                to: "Untouched",
              },
              { to: "Looking" },
            ]
          : { to: "Looking" },
        Unknown: { to: "Looking" },
      },
      Looking: {
        Retry: going,
        Whole: { to: "Restored" },
        Partial: { to: "Broken" },
        Unknown: { stay: "one look that went unanswered says nothing about the volume" },
      },
      Broken: { Retry: { to: "Writing" } },
      Untouched: { Retry: ended },
      Restored: { Retry: ended },
    },
  });
