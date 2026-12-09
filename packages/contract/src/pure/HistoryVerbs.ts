/**
 * Every verb the server files history under, shared by its writers and the panel's readings. The
 * wire keeps `verb` a plain string: older rows may hold verbs no longer written.
 */
export type Verb =
  | "unit.created"
  | "unit.start"
  | "unit.start.now"
  | "unit.start.waitTimedOut"
  | "unit.start.failed"
  | "unit.stop"
  | "unit.stopped.outside"
  | "unit.restarted.outside"
  | "unit.restarted.applied"
  | "unit.stopped.drift"
  | "unit.halted"
  | "unit.exited.unknown"
  | "unit.stopped.diskLimit"
  | "project.created"
  | "project.renamed"
  | "project.deleted"
  | "person.created"
  | "person.updated"
  | "person.passwordReset"
  | "person.signedOut"
  | "system.backup.created"
  | "system.backup.deleted"
  | "system.update.started"
  | "system.restore.credentialsRevoked"
  | "secret.revealed"
  | "operation.recovered";
