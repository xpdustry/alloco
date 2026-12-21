import { useQuery } from "@tanstack/react-query";

import { useCapability } from "../api/capabilities.ts";
import { membershipsQuery } from "../api/orgAdmin.ts";
import { peopleQuery } from "../api/people.ts";
import type { Option } from "../ui/options.ts";

/**
 * Whose activity a feed may be narrowed to: every account for the node's own, else who holds a role
 * on the place, above it or within it, and who holds one on the node, as they act anywhere.
 * `undefined` for a reader who may not list them.
 */
export const useActivityPeople = (scope: string): ReadonlyArray<Option> | undefined => {
  const node = scope === "node";
  const listing = useCapability(
    node ? { action: "person.list", targets: {} } : { action: "member.list", targets: { scope } },
  ).allowed;
  const nodeListing = useCapability({
    action: "member.list",
    targets: { scope: "node" },
  }).allowed;
  const accounts = useQuery({ ...peopleQuery, enabled: node && listing }).data;
  const members = useQuery({ ...membershipsQuery(scope), enabled: !node && listing }).data;
  const nodeMembers = useQuery({
    ...membershipsQuery("node"),
    enabled: !node && listing && nodeListing,
  }).data;
  if (!listing) return undefined;
  const held = [
    ...(members?.memberships ?? []),
    // Read once and kept by the cache, but no longer theirs to see.
    ...(nodeListing ? (nodeMembers?.memberships ?? []) : []).filter(
      (each) => each.scope === "node",
    ),
  ].map((each) => each.person);
  const names = new Map(
    (node ? (accounts?.people ?? []) : held).map(({ id, username }) => [id, username]),
  );
  return Array.from(names, ([value, label]) => ({ value, label, person: label })).toSorted((a, b) =>
    a.label.localeCompare(b.label),
  );
};
