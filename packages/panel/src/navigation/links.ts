import { IdSuffix } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";

const { SUFFIX_PATTERN, LINK_LENGTH, LINK_PATTERN } = IdSuffix;
const FULL = new RegExp(
  `^/o/(org_${SUFFIX_PATTERN})(?:/servers/(unt_${SUFFIX_PATTERN})|/projects/(prj_${SUFFIX_PATTERN}))?(?=[/?#]|$)`,
  "u",
);
const SHORT = new RegExp(`^/(o|projects|servers)/(${LINK_PATTERN})(?=/|$)`, "u");

/** Shorten only the resource prefix, leaving tabs, escaped paths, queries and fragments intact. */
export const panelHref = (to: string) => {
  const [prefix, org, unit, project] = FULL.exec(to) ?? [];
  if (prefix === undefined || org === undefined) return to;
  const rest = to.slice(prefix.length);
  if (unit !== undefined) return `/servers/${unit.slice(-LINK_LENGTH)}${rest}`;
  if (project !== undefined) return `/projects/${project.slice(-LINK_LENGTH)}${rest}`;
  return `/o/${org.slice(-LINK_LENGTH)}${rest}`;
};

/** A pasted link lacks the full IDs carried by in-app navigation. */
export const shortLink = (path: string) => {
  const [prefix, section, code] = SHORT.exec(path) ?? [];
  if (prefix === undefined || code === undefined) return null;
  const kind = section === "o" ? "org" : section === "projects" ? "project" : "unit";
  return { kind, code, rest: path.slice(prefix.length) } as const;
};

export type ShortLink = NonNullable<ReturnType<typeof shortLink>>;

export const expandLink = (link: ShortLink, target: Schemas["LinkTarget"]) => {
  const home = `/o/${target.organisationId}`;
  if (link.kind === "org") return home + link.rest;
  const section = link.kind === "unit" ? "servers" : "projects";
  return `${home}/${section}/${target.id}${link.rest}`;
};
