import { Access, type History, type HistoryVerbs } from "@alloco/contract";

import * as StoreHistory from "#store/History.ts";

import type { Home } from "./Roles.ts";

/** Persist in the mutation's transaction. Only the entry ID goes on the live stream. */
export const append = (entry: {
  readonly actor: History.HistoryActor;
  readonly home: Home;
  readonly verb: HistoryVerbs.Verb;
  readonly detail: Readonly<Record<string, string | boolean>>;
  readonly at: number;
}) =>
  StoreHistory.append({
    target: entry.home === Access.NODE_SCOPE ? { kind: "node" } : { kind: "org", id: entry.home },
    actor: entry.actor,
    verb: entry.verb,
    detail: entry.detail,
    at: entry.at,
  });
