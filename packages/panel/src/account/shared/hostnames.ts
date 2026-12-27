import { ApprovedDomains, Gateway } from "@alloco/contract";

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

const withoutWildcard = (name: string) => (ApprovedDomains.isWildcard(name) ? name.slice(2) : name);

export const checkHostname = (
  hostname: string,
  mode: "exact" | "allowWildcard",
  invalid: string,
) => {
  if (hostname.length > Gateway.MAX_HOSTNAME_LENGTH)
    return "Use a hostname of 253 characters or fewer.";
  const name = mode === "allowWildcard" ? withoutWildcard(hostname) : hostname;
  const labels = name.split(".");
  return labels.length >= 2 &&
    labels.every((label) => LABEL.test(label)) &&
    !/^\d+$/u.test(labels.at(-1) ?? "")
    ? null
    : invalid;
};

export const isInZone = (hostname: string, zone: string) => {
  const name = withoutWildcard(hostname);
  const apex = ApprovedDomains.normalize(zone);
  return name === apex || name.endsWith(`.${apex}`);
};
