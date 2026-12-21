import { describe, expect, it } from "vitest";

import { unreadable, type FileRead, type TextFile } from "../api/files.ts";
import { isNotFound, ProblemError } from "../api/problem.ts";
import { savingOf } from "./EditorActions.tsx";
import {
  editDraft,
  editorView,
  isSaveConflict,
  keptOf,
  saveBaseOf,
  savedDraft,
  settledDraft,
  type Snapshot,
} from "./FileEditor.tsx";

const textFile = (text: string, bom = false, eol: "\n" | "\r\n" = "\n"): TextFile => ({
  kind: "text",
  text,
  bom,
  eol,
});

/** A read as the node answers it: the version follows the exact bytes, as its digest does. */
const read = (text: string, bom = false, eol: "\n" | "\r\n" = "\n"): Snapshot => ({
  file: textFile(text, bom, eol),
  version: `"${bom ? "bom:" : ""}${eol === "\n" ? "lf" : "crlf"}:${text}"`,
});

describe("FileEditor draft sync", () => {
  it("comes back clean when nothing was typed while saving", () => {
    const initial = read("port=25565\n", true, "\r\n");
    const sent = editDraft(initial, null, "port=25570\n");
    const saved = read("port=25570\n", true, "\r\n");
    expect(savedDraft(sent, saved)).toBeNull();
    // Reloaded or discarded while the write ran: nothing to keep either.
    expect(savedDraft(null, saved)).toBeNull();
  });

  it("keeps text typed while a save was in flight, dirty against what was saved", () => {
    const initial = read("port=25565\n");
    const sent = editDraft(initial, null, "port=25570\n");
    const saved = read("port=25570\n");
    const typing = editDraft(initial, sent, "port=25570\nmotd=hi\n");
    const after = savedDraft(typing, saved);
    expect(after).toEqual({ base: saved, text: "port=25570\nmotd=hi\n" });
    // The refetch brings the saved file back: the newer text stays unsaved, with no disk warning.
    expect(editorView(read("port=25570\n"), after)).toMatchObject({
      text: "port=25570\nmotd=hi\n",
      changedOnDisk: false,
      dirty: true,
    });
    // Typing back to what was saved settles clean.
    expect(editDraft(read("port=25570\n"), after, "port=25570\n")).toBeNull();
  });

  it("keeps an undo made while a save was in flight, and drops it if the save failed", () => {
    const initial = read("port=25565\n");
    const sent = editDraft(initial, null, "port=25570\n");
    const undone = editDraft(initial, sent, "port=25565\n", true);
    const saved = read("port=25570\n");
    expect(settledDraft(savedDraft(undone, saved))).toEqual({ base: saved, text: "port=25565\n" });
    expect(settledDraft(undone)).toBeNull();
    expect(settledDraft(sent)).toBe(sent);
  });

  it("shows refetched disk content immediately when clean", () => {
    const initial = read("port=25565\n");
    const replaced = read("port=25566\n", true, "\r\n");
    expect(editorView(initial, null)).toEqual({
      text: "port=25565\n",
      changedOnDisk: false,
      dirty: false,
      encoding: initial.file,
    });
    expect(editorView(replaced, null)).toEqual({
      text: "port=25566\n",
      changedOnDisk: false,
      dirty: false,
      encoding: replaced.file,
    });
  });

  it("flags a change on disk by version, even one the text alone would not show", () => {
    const initial = read("port=25565\n");
    const draft = editDraft(initial, null, "port=25570\n");
    // The same bytes read again stay unflagged.
    expect(editorView(read("port=25565\n"), draft)).toMatchObject({
      changedOnDisk: false,
      dirty: true,
    });
    // Another save changed the bytes: flagged, local edits kept.
    expect(editorView(read("port=25566\n"), draft)).toMatchObject({
      text: "port=25570\n",
      changedOnDisk: true,
      dirty: true,
    });
    // Same text, other line endings: still another file on disk.
    expect(editorView(read("port=25565\n", false, "\r\n"), draft)).toMatchObject({
      changedOnDisk: true,
    });
    // Reloading (clearing the draft) adopts the new disk version cleanly.
    expect(editorView(read("port=25566\n"), null)).toMatchObject({
      text: "port=25566\n",
      changedOnDisk: false,
      dirty: false,
    });
  });

  it("collapses back to clean when reverted on an unchanged file", () => {
    const initial = read("port=25565\n");
    const draft = editDraft(initial, null, "port=25570\n");
    expect(editDraft(initial, draft, "port=25565\n")).toBeNull();
  });
});

describe("FileEditor saving", () => {
  it("never saves over bytes it has not read: two editors, the second is told", () => {
    // Both tabs open the same file.
    const opened = read("motd=hi\n");
    const a = editDraft(opened, null, "motd=from a\n");
    const b = editDraft(opened, null, "motd=from b\n");
    expect(saveBaseOf(opened, false, null)).toEqual({ version: opened.version });
    // B saves first; A has not read since, so its save still presents the version both opened,
    // which the node refuses. A reads the file again: the conflict shows, A's text kept.
    const afterB = read("motd=from b\n");
    expect(savedDraft(b, afterB)).toBeNull();
    expect(editorView(afterB, a)).toMatchObject({
      text: "motd=from a\n",
      changedOnDisk: true,
      dirty: true,
    });
    // Overwriting now presents the version A was told about, and no older one.
    expect(saveBaseOf(afterB, false, null)).toEqual({ version: afterB.version });
    // A file gone since it was read is only ever created again, never replaced.
    expect(saveBaseOf(afterB, true, null)).toEqual({ createOnly: true });
  });

  it("keeps a draft whose file turned into bytes it cannot show, and overwrites only those", () => {
    const opened = read("motd=hi\n");
    const draft = editDraft(opened, null, "motd=mine\n");
    const binary: FileRead = {
      content: { kind: "opaque", reason: "This file contains binary data." },
      version: '"bin"',
    };
    // Nothing typed: the file downloads instead. Typed: the text stays, compared with its start.
    expect(keptOf(binary, null)).toBeNull();
    const kept = keptOf(binary, draft);
    expect(kept).toEqual({ latest: opened, unshown: { version: '"bin"' } });
    expect(editorView(opened, draft)).toMatchObject({ text: "motd=mine\n", dirty: true });
    // A deliberate overwrite replaces the bytes that read found, never anything newer.
    expect(saveBaseOf(opened, false, kept?.unshown ?? null)).toEqual({ version: '"bin"' });
    // Back to text, the editor compares with it as usual.
    const text: FileRead = { content: opened.file, version: opened.version };
    expect(keptOf(text, draft)).toEqual({ latest: opened, unshown: null });
  });

  it("tells a gone file from a read that failed for another reason", () => {
    expect(isNotFound(new ProblemError({ type: "x", status: 404, title: "Not found" }, 404))).toBe(
      true,
    );
    expect(isNotFound(new ProblemError(undefined, 0))).toBe(false);
    expect(isNotFound(new ProblemError(undefined, 503))).toBe(false);
  });

  it("overwrites only a file the node refuses to read, never one a read merely failed on", () => {
    // R3-07: a 413 or a 429 on the recheck is not a conflict; Save keeps presenting the version.
    const refused = (status: number, code: string) =>
      new ProblemError(
        { type: "https://alloco.dev/problems/validation", code, detail: code },
        status,
      );
    expect(unreadable(refused(422, "path_refused"))).toBe(true);
    expect(unreadable(new ProblemError(undefined, 413))).toBe(false);
    expect(unreadable(new ProblemError(undefined, 429))).toBe(false);
    expect(unreadable(refused(403, "forbidden"))).toBe(false);
  });

  it("treats only a version mismatch as another editor's change, never a full volume", () => {
    const conflict = (code: string) =>
      new ProblemError({ type: "https://alloco.dev/problems/conflict", code, title: code }, 409);
    expect(isSaveConflict(conflict("stale_revision"))).toBe(true);
    expect(isSaveConflict(conflict("already_exists"))).toBe(true);
    expect(isSaveConflict(conflict("disk_limit_exceeded"))).toBe(false);
  });

  it("spins only the button that was clicked and holds the other off", () => {
    expect(savingOf(null)).toEqual({ busy: false, save: false, saveAndRestart: false });
    expect(savingOf("save")).toEqual({ busy: true, save: true, saveAndRestart: false });
    expect(savingOf("saveAndRestart")).toEqual({
      busy: true,
      save: false,
      saveAndRestart: true,
    });
  });
});
