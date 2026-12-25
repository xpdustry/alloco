import { Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command } from "effect/ui";

import { jsonText, stringsIn } from "../browser/jsonText.ts";
import { attempt, draftsOf } from "../browser/keptDraft.ts";
import { FileRead } from "./filesApi.ts";

const MOST_FILES = 8;
/** About 2 MiB in UTF-16, of the 5 MB a tab may keep. */
const MOST_TEXT = 1024 * 1024;

const INDEX = "alloco_draft_next-editor";

export const KeptDraft = Schema.Struct({ base: FileRead, text: Schema.String });
type KeptDraft = typeof KeptDraft.Type;

const drafts = draftsOf(KeptDraft);

const DraftRef = { person: Schema.String, unitId: Ids.UnitId, path: Schema.String };

interface Ref {
  readonly person: string;
  readonly unitId: string;
  readonly path: string;
}

const keyOf = ({ person, unitId, path }: Ref) => `${INDEX}_${person}_${unitId}_${path}`;

export const ReadKeptDraft = Command.make("ReadKeptDraft", { args: DraftRef }, (ref) =>
  drafts.read(keyOf(ref)),
);

const write = (key: string, draft: KeptDraft | null) => {
  const store = globalThis.sessionStorage;
  const others = stringsIn(store.getItem(INDEX) ?? "").filter((each) => each !== key);
  if (
    draft === null ||
    draft.base.content.kind !== "text" ||
    Math.max(draft.text.length, draft.base.content.text.length) > MOST_TEXT
  ) {
    drafts.write(key, null);
    store.setItem(INDEX, jsonText(others));
    return;
  }
  const dropped = others.slice(0, Math.max(0, others.length - MOST_FILES + 1));
  for (const old of dropped) store.removeItem(old);
  drafts.write(key, draft);
  store.setItem(INDEX, jsonText([...others.slice(dropped.length), key]));
};

/** Unsaved text survives a reload or signing in again. `null` forgets it. */
export const KeepDraft = Command.make(
  "KeepDraft",
  { args: { ...DraftRef, draft: Schema.NullOr(KeptDraft) } },
  ({ draft, ...ref }) => attempt(() => write(keyOf(ref), draft), undefined),
);
