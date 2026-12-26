import { Access, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, UiHttpApi } from "effect/ui";

import { lasting } from "../../api/Mutations.ts";
import { ListOrganisations } from "../../api/queries.ts";
import { GetMe } from "../../api/session.ts";
import { CheckAccess, ListMemberships } from "../../api/sharedQueries.ts";
import { Problem, problemOf } from "../../ui/problem.ts";
import { NODE_HOME } from "./accessRoles.ts";
import {
  AccessHome,
  AccountOrgNodeClient,
  contract,
  ListInvites,
  ListPeople,
  ListRoles,
} from "./accountOrgNodeApi.ts";

const RIGHTS = [ListMemberships, ListRoles, CheckAccess, GetMe] as const;

const MEMBERSHIPS = [...RIGHTS, ListPeople, ListOrganisations] as const;

export class GrantMembership extends UiHttpApi.CommandService<GrantMembership>()(
  "panel/GrantMembership",
  {
    ...contract,
    group: "access",
    endpoint: "grantMembership",
    invalidates: () => MEMBERSHIPS,
  },
) {
  static readonly layerLasting = lasting(GrantMembership, () => ({
    done: "Member added",
    refused: "Could not add the member",
  })).pipe(Layer.provide(GrantMembership.layer));
}

export class UpdateMembership extends UiHttpApi.CommandService<UpdateMembership>()(
  "panel/UpdateMembership",
  {
    ...contract,
    group: "access",
    endpoint: "updateMembership",
    invalidates: () => MEMBERSHIPS,
  },
) {
  static readonly layerLasting = lasting(UpdateMembership, () => ({
    done: "Role updated",
    refused: "Could not change the role",
  })).pipe(Layer.provide(UpdateMembership.layer));
}

export class RemoveMembership extends UiHttpApi.CommandService<RemoveMembership>()(
  "panel/RemoveMembership",
  {
    ...contract,
    group: "access",
    endpoint: "removeMembership",
    invalidates: () => MEMBERSHIPS,
  },
) {
  static readonly layerLasting = lasting(RemoveMembership, () => ({
    done: "Access removed",
    refused: "Could not remove the access",
  })).pipe(Layer.provide(RemoveMembership.layer));
}

export class CreateInvite extends UiHttpApi.CommandService<CreateInvite>()("panel/CreateInvite", {
  ...contract,
  group: "access",
  endpoint: "createInvite",
  invalidates: () => [ListInvites],
}) {
  static readonly layerLasting = lasting(CreateInvite, () => ({
    refused: "Could not create the invite",
  })).pipe(Layer.provide(CreateInvite.layer));
}

export class WithdrawInvite extends UiHttpApi.CommandService<WithdrawInvite>()(
  "panel/WithdrawInvite",
  {
    ...contract,
    group: "access",
    endpoint: "withdrawInvite",
    invalidates: () => [ListInvites],
  },
) {
  static readonly layerLasting = lasting(WithdrawInvite, () => ({
    done: "Invite revoked",
    refused: "Could not revoke the invite",
  })).pipe(Layer.provide(WithdrawInvite.layer));
}

export class RemoveInvite extends Command.Service<RemoveInvite>()("panel/RemoveInvite", {
  args: { home: AccessHome, inviteId: Ids.InviteId },
  success: Schema.Void,
  error: Problem,
  invalidates: () => [ListInvites],
}) {
  static readonly layer = RemoveInvite.toLayer(
    Effect.map(
      AccountOrgNodeClient,
      ({ access }) =>
        ({ home, inviteId }) =>
          (home === NODE_HOME
            ? access.removeNodeInvite({ params: { inviteId } })
            : access.removeInvite({ params: { orgId: home, inviteId } })
          ).pipe(Effect.asVoid, Effect.mapError(problemOf)),
    ),
  );
  static readonly layerLasting = lasting(RemoveInvite, () => ({
    refused: "Could not remove the invite",
  })).pipe(Layer.provide(RemoveInvite.layer));
}

export class ClearInvites extends Command.Service<ClearInvites>()("panel/ClearInvites", {
  args: { home: AccessHome },
  success: Access.InvitesCleared,
  error: Problem,
  invalidates: () => [ListInvites],
}) {
  static readonly layer = ClearInvites.toLayer(
    Effect.map(
      AccountOrgNodeClient,
      ({ access }) =>
        ({ home }) =>
          (home === NODE_HOME
            ? access.clearNodeInvites()
            : access.clearInvites({ params: { orgId: home } })
          ).pipe(Effect.mapError(problemOf)),
    ),
  );
  static readonly layerLasting = lasting(ClearInvites, () => ({
    refused: "Could not clear the finished invites",
  })).pipe(Layer.provide(ClearInvites.layer));
}

export class CreateRole extends Command.Service<CreateRole>()("panel/CreateRole", {
  args: { home: AccessHome, ...Access.RoleInput.fields },
  success: Access.Role,
  error: Problem,
  invalidates: () => [ListRoles],
}) {
  static readonly layer = CreateRole.toLayer(
    Effect.map(
      AccountOrgNodeClient,
      ({ access }) =>
        ({ home, ...payload }) =>
          (home === NODE_HOME
            ? access.createNodeRole({ payload })
            : access.createRole({ params: { orgId: home }, payload })
          ).pipe(Effect.mapError(problemOf)),
    ),
  );
  static readonly layerLasting = lasting(CreateRole, () => ({
    done: "Role created",
    refused: "Could not create the role",
  })).pipe(Layer.provide(CreateRole.layer));
}

export class UpdateRole extends Command.Service<UpdateRole>()("panel/UpdateRole", {
  args: { home: AccessHome, roleId: Ids.RoleId, ...Access.RoleUpdate.fields },
  success: Access.Role,
  error: Problem,
  invalidates: () => RIGHTS,
}) {
  static readonly layer = UpdateRole.toLayer(
    Effect.map(
      AccountOrgNodeClient,
      ({ access }) =>
        ({ home, roleId, ...payload }) =>
          (home === NODE_HOME
            ? access.updateNodeRole({ params: { roleId }, payload })
            : access.updateRole({ params: { orgId: home, roleId }, payload })
          ).pipe(Effect.mapError(problemOf)),
    ),
  );
  static readonly layerLasting = lasting(UpdateRole, () => ({
    done: "Role saved",
    refused: "Could not save the role",
  })).pipe(Layer.provide(UpdateRole.layer));
}

export class DeleteRole extends Command.Service<DeleteRole>()("panel/DeleteRole", {
  args: { home: AccessHome, roleId: Ids.RoleId },
  success: Schema.Void,
  error: Problem,
  invalidates: () => RIGHTS,
}) {
  static readonly layer = DeleteRole.toLayer(
    Effect.map(
      AccountOrgNodeClient,
      ({ access }) =>
        ({ home, roleId }) =>
          (home === NODE_HOME
            ? access.deleteNodeRole({ params: { roleId } })
            : access.deleteRole({ params: { orgId: home, roleId } })
          ).pipe(Effect.asVoid, Effect.mapError(problemOf)),
    ),
  );
  static readonly layerLasting = lasting(DeleteRole, () => ({
    done: "Role deleted",
    refused: "Could not delete the role",
  })).pipe(Layer.provide(DeleteRole.layer));
}

export const AccessCommandsLive = Layer.mergeAll(
  GrantMembership.layerLasting,
  UpdateMembership.layerLasting,
  RemoveMembership.layerLasting,
  CreateInvite.layerLasting,
  WithdrawInvite.layerLasting,
  CreateRole.layerLasting,
  UpdateRole.layerLasting,
  DeleteRole.layerLasting,
);
