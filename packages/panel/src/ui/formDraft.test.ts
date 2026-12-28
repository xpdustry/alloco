import { assert, describe, it } from "@effect/vitest";

import { follow, type Held, openProblem } from "./formDraft.ts";

interface Limits {
  readonly cpu: string;
  readonly memory: string;
}
interface Saved extends Limits {
  readonly revision: number;
}

const saved: Saved = { cpu: "1", memory: "2", revision: 1 };
const seed = ({ cpu, memory }: Saved): Limits => ({ cpu, memory });
const form = { name: "survival", seed, words: { cpu: "CPU", memory: "memory" } };
const typed = (draft: Partial<Limits>): Held<Saved, Limits> => ({
  base: saved,
  draft: { ...seed(saved), ...draft },
  notice: null,
});

describe("follow", () => {
  it("shows the latest value while nothing is typed", () => {
    const live = { cpu: "4", memory: "8", revision: 2 };
    assert.deepStrictEqual(follow(typed({}), live, form), {
      base: live,
      draft: seed(live),
      notice: null,
    });
  });

  it("keeps what was typed, and takes the other fields from the latest value", () => {
    const { base, draft, notice } = follow(
      typed({ cpu: "3" }),
      { ...saved, memory: "8", revision: 2 },
      form,
    );
    assert.strictEqual(base.revision, 2);
    assert.deepStrictEqual(draft, { cpu: "3", memory: "8" });
    assert.include(notice?.detail, "merged");
  });

  it("names the fields where the edit replaces a newer value", () => {
    const { draft, notice } = follow(
      typed({ cpu: "3" }),
      { ...saved, cpu: "4", revision: 2 },
      form,
    );
    assert.strictEqual(draft.cpu, "3");
    assert.include(notice?.detail, "Your edits to CPU replace newer values");
  });

  it("says nothing of a change to something the form does not show", () => {
    const { base, notice } = follow(typed({ cpu: "3" }), { ...saved, revision: 2 }, form);
    assert.strictEqual(base.revision, 2);
    assert.isNull(notice);
  });

  it("keeps its notice after the next keystroke", () => {
    const live = { ...saved, memory: "8", revision: 2 };
    const merged = follow(typed({ cpu: "3" }), live, form);
    const next = follow({ ...merged, draft: { ...merged.draft, cpu: "35" } }, live, form);
    assert.strictEqual(next.draft.cpu, "35");
    assert.deepStrictEqual(next.notice, merged.notice);
  });

  it("drops the notice once the edit is taken back", () => {
    const live = { ...saved, memory: "8", revision: 2 };
    const merged = follow(typed({ cpu: "3" }), live, form);
    assert.isNull(follow({ ...merged, draft: seed(live) }, live, form).notice);
  });

  it("drops the notice once someone else saved the same edit", () => {
    const { notice } = follow(typed({ cpu: "3" }), { ...saved, cpu: "3", revision: 2 }, form);
    assert.isNull(notice);
  });
});

describe("openProblem", () => {
  const refused = { title: "Conflict", detail: null, requestId: null, status: 409 };
  const stale = { ...refused, code: "stale_revision" };

  it("always says something of a stale save, unless the notice of the merge does", () => {
    assert.include(openProblem(stale, false)?.detail ?? "", "Save again");
    assert.isNull(openProblem(stale, true));
  });

  it("leaves any other refusal as it is", () => {
    assert.deepStrictEqual(openProblem(refused, true), refused);
  });
});
