import { useQuery } from "@tanstack/react-query";
import { UserPlus } from "lucide-react";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { membershipsQuery, useGrantMembership } from "../api/orgAdmin.ts";
import { peopleQuery } from "../api/people.ts";
import { answered, remoteOf } from "../api/remote.ts";
import { useHoldsOnNode } from "../navigation/me.ts";
import { Field, Select } from "../ui/Field.tsx";
import { AddButton } from "../ui/GatedButton.tsx";
import { Words } from "../ui/Group.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { FormDialog } from "./FormDialog.tsx";
import { namesOf } from "./nearest.ts";
import { nameIn } from "./PersonAccess.tsx";
import { RolePreview } from "./RoleAccess.tsx";
import { PlaceAndRole, useAssignable, useGrantable } from "./RoleFields.tsx";
import { viewerRoleOf } from "./roles.ts";

/** The role `person` holds on exactly `scope`, and what both are called; `undefined` without one. */
const heldOn = (
  list: Schemas["MembershipList"] | undefined,
  person: string,
  scope: string,
): { readonly role: string; readonly place: string } | undefined => {
  const held = list?.memberships.find((each) => each.person.id === person && each.scope === scope);
  if (list === undefined || held === undefined) return undefined;
  return {
    role: list.roles.find((each) => each.id === held.roleId)?.name ?? "Custom role",
    place: nameIn(namesOf(list), scope),
  };
};

/**
 * Gives an existing account a role in `org`, on `at` to start with: the organisation, or the
 * project or server it was opened from.
 */
export function AddMemberDialog({
  org,
  at = `org:${org}`,
  onClose,
}: {
  readonly org: string;
  readonly at?: string;
  readonly onClose: () => void;
}) {
  const people = remoteOf(useQuery(peopleQuery), (data) =>
    data.people.filter((each) => !each.disabled),
  );
  const assignable = useAssignable(org, useQuery(membershipsQuery(at)).data?.roles);
  const grant = useGrantMembership();
  const [person, setPerson] = useState("");
  const [scope, setScope] = useState(at);
  const [role, setRole] = useState("");
  const members = useQuery(membershipsQuery(scope));
  const active = answered(people) ? people.data : [];
  const personId = active.some((item) => item.id === person) ? person : "";
  const roleId = role || viewerRoleOf(org);
  const roles =
    useGrantable(
      assignable,
      (each) => ({ action: "member.grant", targets: { scope, role: each } }),
      roleId,
    ) ?? [];
  const picked = roles.find((item) => item.id === roleId);
  // Someone holds one role on a place: the node refuses a second, so it is said before asking.
  const already = heldOn(members.data, personId, scope);
  const gate = useCapability(
    personId === ""
      ? null
      : { action: "member.grant", targets: { resource: personId, scope, role: roleId } },
  );
  return (
    <FormDialog
      title="Add member"
      description="Assign a role to an existing account. Roles they hold on other scopes stay in place."
      submitLabel="Add member"
      gate={gate}
      pending={grant.isPending}
      ready={personId !== "" && already === undefined && !members.isPending && picked !== undefined}
      error={grant.error}
      onSubmit={() => grant.mutate({ personId, scope, roleId }, { onSuccess: onClose })}
      onClose={onClose}
    >
      {people.state === "failed" ? (
        <ProblemBanner
          title="Could not load the people on this node"
          error={people.error}
          onRetry={people.retry}
        />
      ) : (
        <Field label="Person">
          {(id) => (
            <Select
              id={id}
              placeholder="Choose an account"
              value={personId}
              options={active.map((each) => ({
                value: each.id,
                label: each.username,
                person: each.username,
              }))}
              onValueChange={setPerson}
            />
          )}
        </Field>
      )}
      <PlaceAndRole
        org={org}
        roles={roles}
        scope={scope}
        roleId={roleId}
        onScope={setScope}
        onRole={setRole}
      />
      {picked === undefined ? null : <RolePreview role={picked} scope={scope} />}
      {already === undefined ? null : (
        <p role="status" className="text-sm text-pretty wrap-anywhere text-warning-foreground">
          {active.find((each) => each.id === personId)?.username} is already {already.role}{" "}
          {scope === at
            ? "here. Change it from their row in the list."
            : `on ${already.place}. Change it from their row in the list of who has access there.`}
        </p>
      )}
    </FormDialog>
  );
}

/**
 * "Add member" on `scope`: for whoever reads the node's accounts, as picking one takes, and may
 * hand out access there. It is the page's `main` action where it is the only one.
 */
export function AddMemberButton({
  scope,
  main = false,
  onClick,
}: {
  readonly scope: string;
  readonly main?: boolean;
  readonly onClick: () => void;
}) {
  const grant = useCapability({ action: "member.grant", targets: { scope } });
  if (!useHoldsOnNode("members.read")) return null;
  return (
    <AddButton gate={grant} variant={main ? "default" : "outline"} onClick={onClick}>
      <UserPlus aria-hidden className="@max-md/group:hidden" />
      <Words rest="member">Add</Words>
    </AddButton>
  );
}
