import { Access, BuiltInRoles, Ids, Permissions, PermissionScopes } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as FastCheck from "fast-check";

import {
  editedOn,
  EverywhereRole,
  grantsOfForm,
  reachOf,
  shownDraftsOf,
  startOf,
  statusOf,
  toEverywhere,
  type TokenForm,
  TokenRequest,
  toScopes,
  withEverywhereRole,
  withKind,
  withoutScope,
  withScope,
  withScopeAdded,
} from "./agentTokenForm.ts";
import { ALLOWED } from "./shared/accessGates.ts";
import { testToken } from "./shared/TestAccount.ts";
import {
  acme,
  answered,
  beta,
  closed,
  CREW,
  directory,
  night,
  permissionsOf,
  unanswered,
  UNREADABLE,
  web,
} from "./shared/TestDirectory.ts";
import { refilledWith, withPermissions } from "./shared/tokenGrantDraft.ts";

type Permission = Permissions.PermissionId;

const { OWNER_ROLE_ID, VIEWER_ROLE_ID, OPERATOR_ROLE_ID } = BuiltInRoles;

const minting = () => {
  const form = startOf(TokenRequest.Mint(), directory, answered);
  if (form === null) throw new Error("no form");
  return { ...form, name: "laptop" };
};

const editing = (grants: ReadonlyArray<Access.TokenGrant>) => {
  const form = startOf(TokenRequest.Edit({ token: testToken({ grants }) }), directory, answered);
  if (form === null) throw new Error("no form");
  return form;
};

const isReady = (form: TokenForm, gateOn = answered) =>
  statusOf(TokenRequest.Mint(), form, directory, grantsOfForm(form, directory, gateOn), ALLOWED)
    .ready;

const scopesAs = (role: Ids.RoleId, ...ticked: ReadonlyArray<Permission>) => {
  const one = withScope(minting(), directory, null, acme);
  const following = editedOn(one, directory, acme, (shown) => refilledWith(shown, role));
  return ticked.length === 0
    ? following
    : editedOn(following, directory, acme, (shown) =>
        withPermissions(shown, new Set([...shown.permissions, ...ticked])),
      );
};

type Held = ReadonlyMap<string, ReadonlySet<Permission>>;

/** What the token would hold on each scope once every role is chosen and every answer is in. */
const reachedBy = (form: TokenForm): Held => {
  const { access } = form;
  if (access._tag === "Account") return reachedBy({ ...form, access: access.instead });
  const decided =
    access._tag === "Scopes"
      ? {
          ...form,
          access: {
            ...access,
            drafts: access.drafts.filter(({ role, beside }) => role !== null || beside.size > 0),
          },
        }
      : form;
  const reached = new Map<string, ReadonlySet<Permission>>();
  for (const grant of grantsOfForm(decided, directory, answered) ?? []) {
    const gives =
      "roleId" in grant
        ? (permissionsOf(grant.scope, grant.roleId) ?? [])
        : [grant.permission, ...Permissions.closed([grant.permission])];
    const kind = PermissionScopes.kindOfScope(grant.scope);
    const works = [...gives].filter(
      (id) => PermissionScopes.reaches(id, kind) && !Permissions.permissionOf(id).floor,
    );
    reached.set(grant.scope, new Set([...(reached.get(grant.scope) ?? []), ...works]));
  }
  return reached;
};

/** A role that moves stays the role that was chosen, though it does more on a wider scope. */
const rolesIn = (form: TokenForm): ReadonlyArray<Permission> => {
  const { access } = form;
  if (access._tag === "Account") return rolesIn({ ...form, access: access.instead });
  const roles = access._tag === "Scopes" ? access.drafts.map(({ role }) => role) : [access.role];
  return roles.flatMap((role) => (role === null ? [] : [...(permissionsOf(acme, role) ?? [])]));
};

const SCOPES = [acme, beta, night, closed, web];

type Step =
  | { readonly do: "everywhere" | "account" | "role" }
  | { readonly do: "split"; readonly answered: boolean }
  | { readonly do: "everywhereRole"; readonly role: EverywhereRole }
  | { readonly do: "scope"; readonly from: Access.Scope; readonly to: Access.Scope }
  | { readonly do: "add" | "remove"; readonly scope: Access.Scope }
  | { readonly do: "scopeRole"; readonly scope: Access.Scope; readonly role: Ids.RoleId }
  | { readonly do: "toggle"; readonly scope: Access.Scope; readonly permission: Permission };

const scope = FastCheck.constantFrom(...SCOPES);
const everywhereRole = FastCheck.constantFrom(...EverywhereRole.literals);
const steps: FastCheck.Arbitrary<ReadonlyArray<Step>> = FastCheck.array(
  FastCheck.oneof(
    FastCheck.record({
      do: FastCheck.constantFrom<"everywhere" | "account" | "role">(
        "everywhere",
        "account",
        "role",
      ),
    }),
    FastCheck.record({ do: FastCheck.constant<"split">("split"), answered: FastCheck.boolean() }),
    FastCheck.record({
      do: FastCheck.constant<"everywhereRole">("everywhereRole"),
      role: everywhereRole,
    }),
    FastCheck.record({ do: FastCheck.constant<"scope">("scope"), from: scope, to: scope }),
    FastCheck.record({ do: FastCheck.constantFrom<"add" | "remove">("add", "remove"), scope }),
    FastCheck.record({
      do: FastCheck.constant<"scopeRole">("scopeRole"),
      scope,
      role: FastCheck.constantFrom(
        CREW,
        ...EverywhereRole.literals.map((id) => Ids.RoleId.make(id)),
      ),
    }),
    FastCheck.record({
      do: FastCheck.constant<"toggle">("toggle"),
      scope,
      permission: FastCheck.constantFrom(...Permissions.PERMISSION_IDS),
    }),
  ),
  { maxLength: 14 },
);

const take = (form: TokenForm, step: Step): TokenForm => {
  switch (step.do) {
    case "everywhere":
      return toEverywhere(form, directory);
    case "account":
      return withKind(form, true);
    case "role":
      return withKind(form, false);
    case "split":
      return toScopes(form, directory, step.answered ? answered : unanswered);
    case "everywhereRole":
      return withEverywhereRole(form, step.role);
    case "scope":
      return withScope(form, directory, step.from, step.to);
    case "add":
      return withScopeAdded(form, step.scope);
    case "remove":
      return withoutScope(form, step.scope);
    case "scopeRole":
      return editedOn(form, directory, step.scope, (shown) => refilledWith(shown, step.role));
    case "toggle":
      return editedOn(form, directory, step.scope, (shown) => {
        const held = shown.permissions;
        return withPermissions(
          shown,
          held.has(step.permission)
            ? new Set([...held].filter((id) => !Permissions.closed([id]).has(step.permission)))
            : Permissions.closed([...held, step.permission]),
        );
      });
  }
};

const chosenBy = (step: Step): Iterable<Permission> => {
  if (step.do === "everywhereRole") return permissionsOf(acme, step.role) ?? [];
  if (step.do === "scopeRole") return permissionsOf(acme, step.role) ?? [];
  return step.do === "toggle" ? Permissions.closed([step.permission]) : [];
};

const checkSteps = (start: TokenForm, taken: ReadonlyArray<Step>) => {
  let form = start;
  for (const step of taken) {
    const before = reachedBy(form);
    const carried = rolesIn(form);
    form = take(form, step);
    const chosen = new Set(chosenBy(step));
    const anywhere = new Set([...carried, ...[...before.values()].flatMap((held) => [...held])]);
    for (const [at, held] of reachedBy(form)) {
      const had = before.get(at) ?? anywhere;
      const more = [...held].filter((id) => !had.has(id) && !chosen.has(id));
      assert.deepStrictEqual(more, [], `${step.do} widened ${at}`);
    }
    if (form.access._tag !== "Scopes") continue;
    const saved = reachedBy(form);
    for (const shown of shownDraftsOf(form.access.drafts, directory)) {
      if (shown.role !== null && shown.rolePermissions === undefined) continue;
      assert.sameMembers(
        [...(saved.get(shown.scope) ?? [])],
        [...shown.permissions].filter((id) => !Permissions.permissionOf(id).floor),
        `${step.do} saves something else than it shows on ${shown.scope}`,
      );
    }
  }
};

describe("token form", () => {
  it("never grants what was neither shown nor chosen", () => {
    FastCheck.assert(
      FastCheck.property(steps, (taken) => {
        checkSteps(minting(), taken);
        checkSteps(
          editing([
            { scope: acme, roleId: UNREADABLE },
            { scope: web, roleId: Ids.RoleId.make(OWNER_ROLE_ID) },
            { scope: night, permission: "files.read" },
          ]),
          taken,
        );
      }),
      { numRuns: 1500 },
    );
  });

  it("keeps a scope as it is when it is picked again", () => {
    const form = editing([{ scope: acme, roleId: UNREADABLE }]);
    assert.strictEqual(withScope(form, directory, acme, acme), form);
  });

  it("leaves the role to choose when Everywhere cannot carry it", () => {
    for (const form of [
      scopesAs(CREW),
      scopesAs(Ids.RoleId.make(VIEWER_ROLE_ID), "power.control"),
      editedOn(scopesAs(CREW), directory, acme, (shown) =>
        withPermissions(shown, new Set(["files.read"])),
      ),
    ]) {
      const next = toEverywhere(form, directory);
      assert.deepInclude(next.access, { _tag: "Everywhere", role: null });
      assert.isFalse(isReady(next));
    }
    const carried = toEverywhere(scopesAs(Ids.RoleId.make(OPERATOR_ROLE_ID)), directory);
    assert.isTrue(isReady(carried));
    assert.isFalse(isReady(carried, unanswered));
    assert.deepStrictEqual(grantsOfForm(carried, directory, answered), [
      { scope: acme, roleId: Ids.RoleId.make(OPERATOR_ROLE_ID) },
      { scope: web, roleId: Ids.RoleId.make(OPERATOR_ROLE_ID) },
    ]);
  });

  it("leaves the role to choose on a scope that does not have it", () => {
    const moved = withScope(scopesAs(CREW), directory, acme, night);
    assert.isUndefined(grantsOfForm(moved, directory, answered));
    assert.isFalse(isReady(moved));
    assert.isFalse(isReady(withScopeAdded(scopesAs(CREW), night)));
  });

  it("names every place that a role everywhere leaves out", () => {
    assert.deepStrictEqual(reachOf(directory, [acme, web]), {
      on: ["acme", "beta › web"],
      partly: ["beta"],
      missed: ["night", "closed"],
    });
  });
});
