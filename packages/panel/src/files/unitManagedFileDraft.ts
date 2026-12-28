import type { Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";

import type { FileChange } from "./unitManagedFilesApi.ts";

export const TEMPLATE_HINT =
  "Alloco replaces {{NAME}} with its value before each start. Write \\{{NAME}} to keep it literal.";

export const ManagedFileDraft = Schema.Struct({
  target: Schema.String,
  content: Schema.String,
  executable: Schema.Boolean,
});
export type ManagedFileDraft = typeof ManagedFileDraft.Type;

export const FILE_WORDS = { target: "path", content: "contents", executable: "mode" } as const;

export const fileDraftOf = (file: Runtime.ManagedFile | null): ManagedFileDraft => ({
  target: file?.target ?? "",
  content: file?.content ?? "",
  executable: file?.executable ?? false,
});

const ABSOLUTE = /^\/(?!\.\.?(?:\/|$))[^/\0]+(?:\/(?!\.\.?(?:\/|$))[^/\0]+)*$/u;

export const targetProblem = (target: string, files: ReadonlyArray<Runtime.ManagedFile>) => {
  if (!ABSOLUTE.test(target))
    return "Enter the full path of the file, such as /data/server.properties.";
  return files.some((file) => file.target === target)
    ? "Alloco already manages a file at this path."
    : null;
};

export const fileChangeOf = (
  draft: ManagedFileDraft,
  base: Runtime.ManagedFile | null,
): FileChange =>
  base === null
    ? { op: "create", ...draft }
    : {
        op: "update",
        fileId: base.id,
        revision: base.revision,
        ...(draft.content === base.content ? {} : { content: draft.content }),
        ...(draft.executable === base.executable ? {} : { executable: draft.executable }),
      };
