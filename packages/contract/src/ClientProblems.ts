import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as Access from "./Access.ts";
import * as Refusals from "./Refusals.ts";

const decodeMissing = Schema.decodeUnknownOption(Schema.Array(Access.MissingRight));

export const missingOf = (problem: Readonly<Record<string, unknown>>) =>
  Option.getOrElse(decodeMissing(problem["missing"]), (): ReadonlyArray<Access.MissingRight> => []);

export const absoluteLink = (link: string, origin: string | undefined) =>
  origin === undefined || origin === "" || !link.startsWith("/")
    ? link
    : new URL(link, origin).href;

const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

export const transient = (error: unknown) =>
  Effect.map(
    Refusals.read(error),
    (refused) =>
      refused._tag === "unreachable" ||
      ((refused._tag === "status" || refused._tag === "problem") &&
        TRANSIENT_STATUSES.has(refused.status)),
  );

export const backoff = (interval: Duration.Input, patience: Duration.Input) =>
  Schedule.exponential(interval).pipe(
    Schedule.modifyDelay(({ duration }) =>
      Effect.succeed(Duration.min(duration, Duration.seconds(5))),
    ),
    Schedule.upTo({ duration: patience }),
  );

export const patiently = <A, E, R>(
  read: Effect.Effect<A, E, R>,
  interval: Duration.Input,
  patience: Duration.Input,
) => Effect.retry(read, { while: transient, schedule: backoff(interval, patience) });
