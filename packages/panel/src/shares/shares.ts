import { IdSuffix } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";

type Share = Schemas["Share"];

export const serverOf = (scope: string): string | null =>
  scope.startsWith("unit:") && scope.length > "unit:".length ? scope.slice("unit:".length) : null;

export const activeShares = (shares: ReadonlyArray<Share>) =>
  shares.filter((share) => share.revokedAt === null);

export const sharesOf = (shares: ReadonlyArray<Share>, scope: string): ReadonlyArray<Share> =>
  activeShares(shares).filter((share) => share.scope === scope);

/** Another organisation's server this one may wait for. */
export interface SharedServer {
  readonly id: string;
  readonly name: string;
  readonly from: string;
}

export const sharedServers = (incoming: ReadonlyArray<Share>): ReadonlyArray<SharedServer> =>
  activeShares(incoming).flatMap((share) => {
    const id = serverOf(share.scope);
    return id === null ? [] : [{ id, name: share.name, from: share.sourceOrganisationName }];
  });

export const takenReceivers = (shares: ReadonlyArray<Share>, scope: string): ReadonlySet<string> =>
  new Set(sharesOf(shares, scope).map((share) => share.receivingOrganisationId));

export const receiverChoices = <O extends { readonly id: string }>(
  orgs: ReadonlyArray<O>,
  own: string,
  taken: ReadonlySet<string>,
): ReadonlyArray<O> => orgs.filter((org) => org.id !== own && !taken.has(org.id));

const ORG_ID = new RegExp(`^org_${IdSuffix.SUFFIX_PATTERN}$`, "u");

const typedOrgId = (text: string): string | null => {
  const id = text.trim();
  return ORG_ID.test(id) ? id : null;
};

export const BY_ID = "by-id";

export const receiverOf = (
  choices: ReadonlyArray<{ readonly id: string }>,
  picked: string,
  typed: string,
  taken: ReadonlySet<string>,
) => {
  const byId = choices.length === 0 || picked === BY_ID;
  const receiver = byId
    ? typedOrgId(typed)
    : (choices.find((each) => each.id === picked)?.id ?? null);
  return { byId, receiver, taken: receiver !== null && taken.has(receiver) };
};

export const GRANTS =
  "Lets another organisation’s servers start after this one. No access to its console, files, settings, network or status.";

export const shareTitleOf = (fixed: boolean) =>
  fixed ? "Share this server" : "Share a server with an organisation";

export const bySource = (
  shares: ReadonlyArray<Share>,
): ReadonlyArray<{ readonly name: string; readonly shares: ReadonlyArray<Share> }> => {
  const groups = new Map<string, Share[]>();
  for (const share of activeShares(shares)) {
    const group = groups.get(share.sourceOrganisationId);
    if (group === undefined) groups.set(share.sourceOrganisationId, [share]);
    else group.push(share);
  }
  return [...groups.values()].map((list) => ({
    name: list[0]?.sourceOrganisationName ?? "",
    shares: list.toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
  }));
};
