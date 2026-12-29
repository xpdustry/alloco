import * as NodeOS from "node:os";

import * as Effect from "effect/Effect";

import { EngineBadRequest } from "../EngineErrors.ts";

export const SIGKILL = 9;
export const SIGTERM = 15;
const MAX_SIGNAL = 64;
// glibc and musl keep the first two real-time signals for themselves.
const RTMIN = 34;
const NUMBERS = new Map<string, number>(Object.entries(NodeOS.constants.signals));

/** Reads a signal as Docker does: a number, or a name with or without `SIG`. */
export const parse = (operation: string, signal: string) => {
  const name = signal.toUpperCase().replace(/^(?:SIG)?/u, "SIG");
  const realTime = /^SIGRT(?<end>MIN|MAX)(?:[+-](?<offset>\d+))?$/u.exec(name)?.groups;
  const offset = Number(realTime?.["offset"] ?? 0);
  const named =
    realTime === undefined
      ? NUMBERS.get(name)
      : realTime["end"] === "MIN"
        ? RTMIN + offset
        : MAX_SIGNAL - offset;
  const number = /^\d+$/u.test(signal) ? Number(signal) : (named ?? 0);
  return number < 1 || number > MAX_SIGNAL
    ? Effect.fail(EngineBadRequest.make({ operation, detail: `Unknown signal: ${signal}` }))
    : Effect.succeed(number);
};
