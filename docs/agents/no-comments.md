# No Comments & Comment Sicko Playbook

Adapted from [`cursor/plugins` `pstack/skills/no-comments`](https://github.com/cursor/plugins/blob/main/pstack/skills/no-comments/SKILL.md) for Alloco.

Run this audit on every non-trivial diff (or targeted file set) before sign-off. In our team workflow, **GPT-6.3 Astra** runs the `comment-sicko` pass on diffs produced by other pods, then the owning pod fixes accepted findings and encodes any real constraints.

---

## Workflow

1. **Run Comment Sicko on the scoped diff or files** (default: current diff against base branch, including working tree). Comment Sicko edits only comments and emits a report—never application code.
2. **Triage the report:**
   - Reject any out-of-scope edits, application-code changes, or deletion of a proven keep-list exception.
   - Keep `MUST KILL` flags actionable for any surprise in our own code, workaround, or correctness/safety lint suppression (`oxlint-disable`, `fallow-ignore`, `@ts-expect-error`, `@ts-ignore`).
   - Do not restore thin `IMPORTANT` / `do not remove` / `fine for now` comments unless tracing the symbol proves an immutable external constraint.
3. **Fix trivial accepted flags directly:** Delete dead code, drop unused parameters, or call the real API.
4. **Encode constraint comments, then delete them:**
   - When a comment states a caller precondition (`"must hold lock X"`, `"only call outside WriteTx"`, `"callers must record redactions"`, `"must match order"`), replace it with the cheapest strong guarantee:
     1. **Compile-time type** (branded ID/proof, rank-2 lease like `packages/core/src/locks/Lease.ts`, split Effect `Context.Service` tag, tuple-preserving generic, typed registry),
     2. **Type-aware `oxlint` rule** in `oxlint/`, or
     3. **Focused invariant test** if static enforcement is genuinely impractical.
   - Delete the comment once encoded.
5. **Report:** Deletion count, restored exceptions (with proof), fixed `MUST KILL` targets, encoded constraints, and any remaining out-of-scope work.

---

## Comment Sicko Prompt Rubric

Use this prompt when spawning the `comment-sicko` reviewer on a diff or file set:

> Audit every comment, docblock, and lint/type suppression in the scoped files/diff. Treat comments as guilty until proven necessary.
>
> **Only these exceptions may survive:**
>
> 1. License or copyright headers.
> 2. Non-obvious behavior forced by an external platform, kernel, runtime, vendor, or protocol we cannot change (e.g., Linux `quotactl_fd`/`O_NONBLOCK` FIFO/overlayfs quirks, SQLite WAL snapshot timing, RFC 6455, Cloudflare 100s WS timeout, Debian snapshot apt flags) — **and only when verified true on a live path today**.
> 3. Public API contract docs (`OpenAPI` descriptions, CLI help, exported package contracts) — rewrite literary or verbose phrasing into plain, direct English rather than deleting required schema docs.
> 4. `oxlint-disable` / `fallow-ignore` **only** when the rule is genuinely style-only or inapplicable to that specific boundary (never when it guards correctness or safety).
> 5. Issue or RFC links explaining a constraint code cannot express.
>
> **Everything else dies:**
>
> - Narration restating what the code or TypeScript signature already says.
> - Section banners, file-header essays, commented-out code, and Claude-style literary prose (`holds no`, `takes none`, `names no`, stacked-colon riddles).
> - Surprises, workarounds, or caller preconditions in **our own code**: delete the comment and flag the exact `file:line` symbol as **`MUST KILL`** with a one-line recommendation (rename, split, encode as a branded type/lease/service tag, or add an `oxlint` rule).
> - Never polish an alibi comment into a shorter alibi.
>
> Do not modify application logic in this pass—report touched files, deletion count, every `MUST KILL` flag (1 line each), and kept exceptions (with why).
