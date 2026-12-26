const CALVER = /^([1-9]\d{3})\.([1-9]|1[0-2])\.(0|[1-9]\d*)(-dev)?$/u;

/** Local checkouts and the labs use 0.0.0 until a build stamps the version. */
export const parseVersion = (value: string) => {
  if (value === "0.0.0" || value === "0.0.0-dev") {
    return { year: 0, month: 0, build: 0, dev: value.endsWith("-dev") };
  }
  const match = CALVER.exec(value);
  if (match === null) return undefined;
  const build = Number(match[3]);
  if (!Number.isSafeInteger(build)) return undefined;
  return { year: Number(match[1]), month: Number(match[2]), build, dev: match[4] !== undefined };
};

/** A development build precedes the corresponding release. */
export const compareVersions = (left: string, right: string): number | undefined => {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (a === undefined || b === undefined) return undefined;
  return a.year - b.year || a.month - b.month || a.build - b.build || Number(b.dev) - Number(a.dev);
};
