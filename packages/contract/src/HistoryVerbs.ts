/**
 * Every verb the server files history under, shared by its writers and the panel's readings. The
 * wire keeps `verb` a plain string: older rows may hold verbs no longer written.
 */
export type Verb =
  | "unit.created"
  | "unit.updated"
  | "unit.start"
  | "unit.start.now"
  | "unit.start.waitTimedOut"
  | "unit.start.failed"
  | "unit.ready.timedOut"
  | "unit.stop"
  | "unit.stopped.outside"
  | "unit.restarted.outside"
  | "unit.restarted.applied"
  | "unit.stopped.drift"
  | "unit.halted"
  | "unit.exited.unknown"
  | "unit.stopped.diskLimit"
  | "unit.console.sent"
  | "unit.exec"
  | "unit.forward"
  | "unit.deploy"
  | "project.created"
  | "project.renamed"
  | "project.deleted"
  | "domain.zone.proven"
  | "domain.zone.revoked"
  | "domain.verified.manually"
  | "domain.approved.changed"
  | "domain.verified.approved"
  | "domain.settings.changed"
  | "domain.routing.changed"
  | "access.invite.created"
  | "access.invite.accepted"
  | "access.invite.withdrawn"
  | "access.invite.removed"
  | "access.invites.cleared"
  | "access.member.granted"
  | "access.member.updated"
  | "access.member.removed"
  | "access.role.created"
  | "access.role.updated"
  | "access.role.deleted"
  | "access.share.created"
  | "access.share.revoked"
  | "access.token.created"
  | "access.token.updated"
  | "access.token.revoked"
  | "access.exec.lost"
  | "person.created"
  | "person.updated"
  | "person.passwordReset"
  | "person.signedOut"
  | "person.view.started"
  | "person.view.ended"
  | "system.backup.created"
  | "system.backup.deleted"
  | "system.update.started"
  | "system.restart.started"
  | "system.buildCache.cleared"
  | "system.settings.changed"
  | "system.masterKey.exported"
  | "system.masterKey.confirmed"
  | "system.restore.credentialsRevoked"
  | "secret.revealed"
  | "volume.export"
  | "volume.import"
  | "operation.recovered";

/** Failures also appear with the server events they concern. */
export const categories = [
  "servers",
  "failures",
  "projects",
  "domains",
  "access",
  "commands",
  "storage",
  "system",
] as const;
export type Category = (typeof categories)[number];

export const byCategory: Readonly<Record<Category, ReadonlyArray<Verb>>> = {
  servers: [
    "unit.created",
    "unit.updated",
    "unit.start",
    "unit.start.now",
    "unit.start.waitTimedOut",
    "unit.start.failed",
    "unit.ready.timedOut",
    "unit.stop",
    "unit.stopped.outside",
    "unit.restarted.outside",
    "unit.restarted.applied",
    "unit.stopped.drift",
    "unit.halted",
    "unit.exited.unknown",
    "unit.stopped.diskLimit",
    "unit.deploy",
  ],
  failures: [
    "unit.start.waitTimedOut",
    "unit.start.failed",
    "unit.ready.timedOut",
    "unit.restarted.applied",
    "unit.halted",
    "unit.exited.unknown",
    "unit.stopped.diskLimit",
  ],
  projects: ["project.created", "project.renamed", "project.deleted"],
  domains: [
    "domain.zone.proven",
    "domain.zone.revoked",
    "domain.verified.manually",
    "domain.approved.changed",
    "domain.verified.approved",
    "domain.settings.changed",
    "domain.routing.changed",
  ],
  access: [
    "access.invite.created",
    "access.invite.accepted",
    "access.invite.withdrawn",
    "access.invite.removed",
    "access.invites.cleared",
    "access.member.granted",
    "access.member.updated",
    "access.member.removed",
    "access.role.created",
    "access.role.updated",
    "access.role.deleted",
    "access.share.created",
    "access.share.revoked",
    "access.token.created",
    "access.token.updated",
    "access.token.revoked",
    "access.exec.lost",
    "person.created",
    "person.updated",
    "person.passwordReset",
    "person.signedOut",
    "person.view.started",
    "person.view.ended",
    "secret.revealed",
  ],
  commands: ["unit.console.sent", "unit.exec", "unit.forward"],
  storage: [
    "system.buildCache.cleared",
    "system.backup.created",
    "system.backup.deleted",
    "volume.export",
    "volume.import",
  ],
  system: [
    "system.update.started",
    "system.restart.started",
    "system.settings.changed",
    "system.masterKey.exported",
    "system.masterKey.confirmed",
    "system.restore.credentialsRevoked",
    "operation.recovered",
  ],
};

export const SEARCH_LIMIT = 128;
