import * as Effect from "effect/Effect";
import * as Str from "effect/String";

import { EngineBadRequest } from "../EngineErrors.ts";

const NUMBERS: Readonly<Record<string, number>> = {
  HUP: 1,
  INT: 2,
  QUIT: 3,
  ILL: 4,
  TRAP: 5,
  ABRT: 6,
  BUS: 7,
  FPE: 8,
  KILL: 9,
  USR1: 10,
  SEGV: 11,
  USR2: 12,
  PIPE: 13,
  ALRM: 14,
  TERM: 15,
  STKFLT: 16,
  CHLD: 17,
  CONT: 18,
  STOP: 19,
  TSTP: 20,
  TTIN: 21,
  TTOU: 22,
  URG: 23,
  XCPU: 24,
  XFSZ: 25,
  VTALRM: 26,
  PROF: 27,
  WINCH: 28,
  IO: 29,
  PWR: 30,
  SYS: 31,
};
const MAX_SIGNAL = 64;
// glibc and musl keep the first two real-time signals for themselves.
const RTMIN = 34;
export const SIGKILL = 9;
export const SIGTERM = 15;

const numberOf = (signal: string): number | undefined => {
  if (/^\d+$/u.test(signal)) return Number(signal);
  const name = Str.toUpperCase(signal).replace(/^SIG/u, "");
  const realTime = /^RT(?<end>MIN|MAX)(?:[+-](?<offset>\d+))?$/u.exec(name)?.groups;
  if (realTime === undefined) return NUMBERS[name];
  const offset = Number(realTime["offset"] ?? 0);
  return realTime["end"] === "MIN" ? RTMIN + offset : MAX_SIGNAL - offset;
};

/** Reads a signal as Docker does: a number, or a name with or without `SIG`. */
export const parse = (operation: string, signal: string) => {
  const number = numberOf(signal);
  return number === undefined || number < 1 || number > MAX_SIGNAL
    ? Effect.fail(EngineBadRequest.make({ operation, detail: `Unknown signal: ${signal}` }))
    : Effect.succeed(number);
};
