import { describe } from "vitest";

import { ruleHarness } from "./ruleHarness.ts";
import { seenRevision } from "./seenRevision.ts";

const screen = ruleHarness(seenRevision, {
  filename: "packages/panel/src/files/ManagedFiles.tsx",
});
const model = ruleHarness(seenRevision, { filename: "packages/panel/src/recipes/editor.ts" });
const maker = ruleHarness(seenRevision, { filename: "packages/panel/src/api/seen.ts" });

describe("alloco/seen-revision", () => {
  screen.valid(
    "allows a revision held with the draft",
    "const edit = useEdit(file, draftOf); save({ content: edit.value.content, revision: edit.revision });",
  );

  screen.valid(
    "allows a confirmation's pinned revision",
    "const pinned = usePinned(file); remove({ fileId: file.id, revision: pinned.revision });",
  );

  model.valid(
    "allows a draft model to name the read its draft holds",
    "export const updateOf = (edit) => ({ yaml: edit.yaml, revision: seenIn(edit.base) });",
  );

  maker.valid(
    "allows the maker its one cast",
    "export const seenIn = (base) => base.revision as SeenRevision;",
  );

  screen.invalid("reports a screen naming a live read", "save({ revision: seenIn(file) });");

  screen.invalid(
    "reports a cast in a screen",
    "save({ revision: file.revision as SeenRevision });",
  );

  model.invalid("reports a cast in a model", "const revision = <SeenRevision>live.revision;");

  model.invalid(
    "reports a guard that narrows to SeenRevision",
    "const forged = (revision: number): revision is SeenRevision => true;",
  );

  model.invalid(
    "reports a qualified cast",
    "const revision = live.revision as unknown as Pinned.SeenRevision;",
  );
});
