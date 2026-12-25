/** Durations as the CLI takes them, `30s`, `5m`, `1h30m` or `7d`, held as whole seconds. */
import { CliError, Flag } from "effect/cli";
import * as Effect from "effect/Effect";

export const EXAMPLES = "a duration such as 30s, 5m or 1h30m";

const SPAN = /^(?=\d)(?:(?<d>\d+)d)?(?:(?<h>\d+)h)?(?:(?<m>\d+)m)?(?:(?<s>\d+)s)?$/u;

/** Days down to seconds. */
export const UNITS = [
  ["d", 86_400],
  ["h", 3600],
  ["m", 60],
  ["s", 1],
] as const;

/** Whole seconds as {@link parse} reads them, in hours at most: `45s`, `5m`, `1h30m`, `48h`. */
export const format = (seconds: number) => {
  const parts: Array<string> = [];
  let left = Math.max(0, Math.floor(seconds));
  for (const [unit, size] of UNITS.slice(1)) {
    const whole = Math.floor(left / size);
    left -= whole * size;
    if (whole > 0) parts.push(`${whole}${unit}`);
  }
  return parts.length === 0 ? "0s" : parts.join("");
};

/** The seconds `given` spells, `undefined` for anything else and for zero. */
export const parse = (given: string) => {
  const { d = "0", h = "0", m = "0", s = "0" } = SPAN.exec(given)?.groups ?? {};
  const seconds = Number(d) * 86_400 + Number(h) * 3600 + Number(m) * 60 + Number(s);
  return seconds > 0 ? seconds : undefined;
};

/** A flag taking a duration of `min` to `max` seconds, as that many seconds. */
export const flag = (
  name: string,
  description: string,
  bounds: { readonly min: number; readonly max: number },
) =>
  Flag.String(name).pipe(
    Flag.withMetavar("DURATION"),
    Flag.withDescription(`${description}, ${format(bounds.min)} to ${format(bounds.max)}`),
    Flag.mapEffect((given) => {
      const seconds = parse(given);
      return seconds !== undefined && seconds >= bounds.min && seconds <= bounds.max
        ? Effect.succeed(seconds)
        : Effect.fail(
            CliError.ValidationError.make({
              message: `invalid --${name} "${given}": expected ${EXAMPLES}, from ${format(bounds.min)} to ${format(bounds.max)}`,
            }),
          );
    }),
  );
