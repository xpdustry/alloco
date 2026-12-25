import { Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command } from "effect/ui";

import { draftsOf } from "../browser/keptDraft.ts";
import {
  draftOfKept,
  isModified,
  keptOf,
  KeptServer,
  ServerDraft as ServerDraftSchema,
} from "./createServerDraft.ts";

const drafts = draftsOf(KeptServer);

const keyOf = (projectId: Ids.ProjectId) => `alloco_draft_next-server_${projectId}`;

export const ReadServerDraft = Command.make(
  "ReadServerDraft",
  { args: { projectId: Ids.ProjectId } },
  ({ projectId }) =>
    Effect.map(drafts.read(keyOf(projectId)), (kept) => (kept === null ? null : draftOfKept(kept))),
);

/** Survives a reload or signing in again, without the secrets typed in it. */
export const KeepServerDraft = Command.make(
  "KeepServerDraft",
  { args: { projectId: Ids.ProjectId, draft: Schema.NullOr(ServerDraftSchema) } },
  ({ projectId, draft }) =>
    drafts.keep(keyOf(projectId), draft === null || !isModified(draft) ? null : keptOf(draft)),
);
