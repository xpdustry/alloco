const SPAN = /^(?=\d)(?:(?<d>\d+)d)?(?:(?<h>\d+)h)?(?:(?<m>\d+)m)?(?:(?<s>\d+)s)?$/u;

export const EXAMPLE = "a duration such as 30s, 5m, 1h30m or 7d";

/** The seconds in `30s`, `5m`, `1h30m` or `7d`; `NaN` for anything else and for zero. */
export const secondsIn = (given: string) => {
  const { d = "0", h = "0", m = "0", s = "0" } = SPAN.exec(given)?.groups ?? {};
  const seconds = Number(d) * 86_400 + Number(h) * 3600 + Number(m) * 60 + Number(s);
  return seconds > 0 ? seconds : Number.NaN;
};
