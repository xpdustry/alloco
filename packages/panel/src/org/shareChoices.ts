import { Access, Ids } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

type Share = Access.Share;

export const SharedScope = Access.Share.fields.scope;

export const activeShares = (shares: ReadonlyArray<Share>) =>
  shares.filter(({ revokedAt }) => revokedAt === null);

export const sharesOf = (shares: ReadonlyArray<Share>, scope: Access.Scope | null) =>
  activeShares(shares).filter((share) => share.scope === scope);

export const sharesBySource = (shares: ReadonlyArray<Share>) => {
  const groups = new Map<Ids.OrgId, ReadonlyArray<Share>>();
  for (const share of activeShares(shares))
    groups.set(share.sourceOrganisationId, [
      ...(groups.get(share.sourceOrganisationId) ?? []),
      share,
    ]);
  return [...groups].map(([orgId, list]) => ({
    orgId,
    name: list[0]?.sourceOrganisationName ?? orgId,
    shares: list.toSorted(
      Order.flip(Order.mapInput(DateTime.Order, ({ createdAt }: Share) => createdAt)),
    ),
  }));
};

export const BY_ID = "by-id";

const decodeOrgId = Schema.decodeUnknownOption(Ids.OrgId);

export const receiverOf = (options: {
  readonly choices: ReadonlyArray<{ readonly id: Ids.OrgId }>;
  readonly picked: string | null;
  readonly typed: string;
  readonly taken: ReadonlySet<Ids.OrgId>;
}) => {
  const { choices, picked, typed, taken } = options;
  const byId = choices.length === 0 || picked === BY_ID;
  const receiver = byId
    ? Option.getOrNull(decodeOrgId(typed.trim()))
    : (choices.find(({ id }) => id === picked)?.id ?? null);
  return { byId, receiver, taken: receiver !== null && taken.has(receiver) };
};

export const typedOrgProblem = (typed: string, taken: boolean) => {
  if (taken) return "Already shared with that organisation.";
  return Str.isEmpty(typed.trim()) || Option.isSome(decodeOrgId(typed.trim()))
    ? null
    : "An organisation ID starts with org_.";
};
