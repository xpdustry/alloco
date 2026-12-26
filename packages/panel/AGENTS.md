# Panel

`effect/ui` + `effect/ui/kit` on Vite 8 + Tailwind 4. Server calls go through `src/api/`, typed by `@alloco/contract`.

## Entry, state & shells

- Entry (`src/main.ts` -> `src/App.ts`): lazy-load screens with `Component.lazy` in `src/shell/screens.ts` so the first visit stays inside its budget. `settingsGroups` (`src/shell/settingsPages.ts`) drives both the desktop sidebar and phone `/settings` hub; settings pages have no internal tabs.
- Reads: give every query a `layerLive` built with `tracked` (`src/api/tracked.ts`) passing `topics`, `shape`, `ids` and `cursor` (return `null` when absent); `CursorGate` handles re-reads, so never poll or invalidate by hand. Use `retainedQueryValue` (`src/api/retainedQueryValue.ts`) so failed refreshes do not look empty, and show failures with `ProblemBanner`.
- Two shells: `public/boot.js` sets `data-shell` before first paint (`phone` below `48rem` wide or coarse `< 31.25rem` tall; `desktop` otherwise). Use `phone:` / `desk:` and `Viewport`'s `shell` prop for chrome, never `md:`. Keep one component tree across shell changes so drafts survive rotation or resize.
- Unsaved changes & editing: in-place edits have no local Save button; register them with the unsaved pill via `holdUnsaved` (`src/ui/UnsavedForms.ts`). Single-item create/edit uses a dialog. Show read-only settings as plain values, never disabled controls, and hide unauthorized add/invite buttons.
- Shared dialogs: open dialogs reachable from multiple shells or screens via `ask` (`src/shell/ShellDialogs.ts`), never mounted inside a shell-specific sidebar or list.
- Imprimé: keep Imprimé print off tables, logs and form fields; keep state and project colors independent of `data-imprime` palettes.

## Shared components (`src/ui/`)

| Need                                   | Component                                                                                            |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Screen frame, header, section tabs     | `Page`, `ScreenHeader` (`src/ui/Page.ts`), `SectionNav`                                              |
| Card group, header & rows              | `Group` / `GroupHead` (`src/ui/Group.ts`), `Card` (`src/ui/Card.ts`)                                 |
| Full-bleed tool (console, logs, files) | `Pane` + `PaneBar` (`src/ui/Card.ts`), `Page` with `pane`                                            |
| Settings forms & rows                  | `TextRow`, `SwitchRow`, `SelectRow`, `ControlRow`, `WideRow` (`src/ui/FormRows.ts`), `holdUnsaved`   |
| Typed multi-value inputs               | `ValueList` (`src/ui/ValueList.ts`)                                                                  |
| Actions & menus                        | `Button`, `GatedButton`, `Menu`, `ToolbarToggle`, `RemoveButton`                                     |
| Fields                                 | `TextField`, `SelectField`, `FilterField`, `ViewPicker`, `HiddenFileInput`                           |
| Dialogs, sheets & disclosures          | `Dialog`, `FormDialog`, `ConfirmDialog`, `DialogCancel`, `Disclosure`, `Fold`, `FoldGlyph`           |
| Copyable values                        | `CopyValue` (`src/ui/CopyValue.ts`)                                                                  |
| Notices, empty & error states          | `Callout`, `EmptyState`, `ProblemBanner`, `Notices`, `Toaster`                                       |
| Code & log views                       | `FileCodeEditor` (`src/files/CodeEditor.ts`), `src/console/LogLines.ts`                              |
| Projects, servers & permissions        | `UnitState` (`StateBadge` / `StatePill`), `PermissionOutline` (`src/account/shared/`), `FoldSection` |

## Checks & probes

- Dev & tests: run `bun run dev` from repo root for panel (`:5173`) + fake node (`:4180`, auto-signed in); inside `packages/panel` it starts Vite alone. Unit/story/scene/play tests (`*.{,story.,scene.,play.}test.ts`) run without a DOM; `e2e/` uses a small node and `e2e/fleet/` uses the showcase node (`e2e/fleet/seed.ts`). E2E tags live in `playwright.config.ts`; bundle budgets live in `scripts/bundleBudget.ts`.
- Lint: reuse or extend `src/ui/` wrappers and compose `effect/ui/kit` inside `src/ui/`; panel rules live in `oxlint/` and `.oxlintrc.json`.
- Playwright probes: register every new screen, fold, state or popup in:
  - `e2e/rhythm.spec.ts`: alignment, heading scale, gaps, table head heights, truncation, filter/toggle stability.
  - `e2e/motion.spec.ts`: frame-by-frame fold and dialog stability (normal and reduced motion).
  - `e2e/touch.spec.ts`: 44px touch targets and non-overlapping hitboxes on phones.
  - `e2e/fleet/popups.spec.ts`: tooltips and popovers at both edges and middle on desktop, phone and Firefox.
