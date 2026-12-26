# Panel guidelines

`effect/ui` + `effect/ui/kit` on Vite 8 + Tailwind 4. Server calls go through `src/api/`, typed by the endpoints of `@alloco/contract`.

## Checks

Run these from the repo root. `bun run dev` inside `packages/panel` starts Vite alone, without the fake node.

- Dev server: `bun run dev` (panel on `:5173` + fake node on `:4180`, auto-signed in). Keep product CSS in `src/styles.css` and `src/styles/`.
- Static & unit: `bun run check` (format, recipe schema check, oxlint, typecheck, fallow, vitest).
- Browser E2E: `bun run test:e2e`. Tags: untagged = desktop, `@phone` = phones, `@mobile` = desktop + phone, `@touch` = Pixel, iPhone, `@idle` and `@firefox` = desktop + Firefox.
- Bundle: `bun run build:panel && bun run check:bundle`. Budgets live in `scripts/bundleBudget.ts`.

## Architecture

- **Components:** `Html.component({ name, props, model, message, queries }).make({ init, update, view })`. Models, messages and props are schemas. A view function such as `Button(h, options)` takes the builder `h` first and is stateless.
- **Entry:** `src/main.ts` mounts `App`, which picks the shell, the sign-in page or the setup screens. Load screens with `Component.lazy`, so the first visit stays inside its budget.
- **Contract:** build an `HttpApi` from the shared endpoints of `@alloco/contract` (see `src/api/PanelApi.ts`), then declare each read as a `UiHttpApi.QueryService` and each write as a `UiHttpApi.CommandService`. `scripts/pureCalls.ts` marks contract calls as pure, so endpoints no screen uses are left out of the bundle.
- **Fresh reads:** give every query a `layerLive` made with `tracked` (`src/api/tracked.ts`). It takes `topics`, a `shape`, the `ids` a snapshot covers, and a `cursor` callback. The callback is required: return `null` when the snapshot does not have a cursor. `CursorGate` compares cursors with the event stream and decides what to read again; screens never poll or invalidate by hand.
- **Failed reads:** a read that failed or is still loading is not empty. `retainedQueryValue` (`src/api/retainedQueryValue.ts`) keeps the last value through a failed refresh and drops it once access is refused. Show failures with `ProblemBanner`.
- **Effects:** work goes in a `Command`, streams in a `Subscription`, and DOM access in a `Mount`. Browser code without a view lives in `src/browser/`.

## Start from shared components

Reuse or extend `src/ui/` wrappers instead of writing screen-local variants. Compose `effect/ui/kit` parts inside `src/ui/`; oxlint lists the few parts a screen may import.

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

## Shells, layout & touch

- **Two shells:** `public/boot.js` sets `data-shell` before first paint (phone below `48rem` wide or touchscreen below `31.25rem` tall; desktop otherwise, including iPads and touch laptops). Use `phone:` / `desk:` and the `shell` prop from `Viewport` for chrome, never `md:`. Keep one component tree across shell changes so drafts survive rotation/resize.
- **Responsive rules:** content density follows width (`sm:`, `lg:`, container queries); touch targets follow primary pointer (`pointer-coarse:` = 44px; mouse/trackpad = compact).
- **Screen rhythm:** every screen uses `Page` (default `100rem` max width, `width: "form"` = `46rem` for settings, `pane` for full-bleed tools on phones). Cards hold rows only; titles, counts, filters and actions sit above in `GroupHead`.
- **Keyboard & safe areas:** `src/browser/watchViewport.ts` tracks `--vv-top`, `--vv-height`, `--kb` and `data-keyboard`. Anything floating at the bottom edge must register its height in `--floor` (`src/styles/dock.css`); screens claiming the bottom edge mark `data-dockless`.

## Navigation & history

- **Phone dock:** destinations only (Fleet, Activity, Recipes, Settings + Jump). No menu drawer; give new features a place on a screen.
- **History semantics:** `Link(h, to, kind)`: opening a deeper screen pushes; switching sections (`SectionNav`) uses `"section"`; the header back arrow goes `"up"`. Back closes open sheets/dialogs/menus first; hold it with `BackHolder`.
- **Settings:** `settingsGroups` (`src/shell/settingsPages.ts`) drives both the desktop sidebar drill-in and the phone `/settings` hub. Settings pages have no internal tabs.
- **Shared dialogs:** dialogs reachable from multiple shells/places open via `ask` (`src/shell/ShellDialogs.ts`), never mounted inside a shell-specific sidebar or list.

## Interaction & visual rules

- **Settings & editing:** in-place edits have no local Save button; hand them to the unsaved pill with `holdUnsaved`. Creating/editing a single list item uses a dialog with its own submit. Show read-only settings as plain values, never disabled controls; hide unauthorised add/invite buttons.
- **Overlays & folds:** `Dialog` is always a sheet on phones (the header `×` is its only visible dismissal button; Back and swiping down also close it; use `DialogCancel` so Cancel hides on sheets). Put fold padding/borders inside `Disclosure` panels so header rows never jump; use `holdTop` when dialog content changes height.
- **Motion:** share `ease-panel` / `var(--ease-panel)` (`PANEL_EASE` in `src/browser/panelMotion.ts`): `150ms` (`--duration-pop`) for menus, popovers, tooltips and dialogs, `250ms` for sidebars and sheets, `300ms` for folds, `200ms` for fold chevrons and floating footers. Transform and opacity only, never looping.
- **Copy & remove:** `CopyValue` is the only copyable-value affordance (`long: "cut" | "cut-start" | "unfold" | "wrap" | "frame"`). Use `RemoveButton` / trash icon for destructive removal; reserve `×` for closing, clearing, or unchecking.
- **Server state & Imprimé:** read status once via `UnitState`. Keep Imprimé print off tables, logs, and form fields; keep state/project colours independent of `data-imprime` palettes.

## Tests

- Pure logic: `*.test.ts`. One component's update without a page: `*.story.test.ts` with `Story`. A rendered view: `*.scene.test.ts`. A whole flow: `*.play.test.ts` with `HtmlPlay` and `HtmlLocator`, on `PanelTest` and `TestNode` (`src/api/`).
- These run without a DOM emulator. What needs layout, focus or real scrolling belongs in Playwright.
- `e2e/` runs on a small node per worker. `e2e/fleet/` runs on a showcase node per worker with four organisations, seeded by `e2e/fleet/seed.ts`; use it for many servers, several organisations or live readings.

## Automated enforcement

Don't duplicate linted details here — CI enforces them directly:

- **Oxlint (`oxlint/`, `.oxlintrc.json`):** `no-restricted-imports` (outside `ui/`, only the `effect/ui/kit` parts on the allowlist may be imported, except in the few files `.oxlintrc.json` exempts by name), `no-direct-fetch-in-ui`, `no-width-keyed-target-size`, `no-unscoped-has`, `no-copy-marks`, `no-raw-bytes-units`, `no-raw-resize-observer`, `no-native-title-tooltip`, `panel-button`, `panel-raw-button`, `panel-raw-select`, `panel-file-input`, `panel-tone`, `panel-surface`, `panel-dialog`, `panel-copy-value`, `panel-popup-look`, `panel-remove`, `panel-motion`, `panel-viewport`.
- **Playwright probes (`e2e/`):** when adding a screen, fold, or state, register it in:
  - `e2e/rhythm.spec.ts` — alignment, heading scale, gaps, table head heights, truncation, filter/toggle stability
  - `e2e/motion.spec.ts` — frame-by-frame fold and dialog stability (normal + reduced motion)
  - `e2e/touch.spec.ts` — 44px touch targets and non-overlapping hitboxes on phones
  - `e2e/fleet/popups.spec.ts` — every kind of tooltip and popover, at both edges and the middle, on desktop, phone and Firefox: no needless wrapping, overlapping or cut-off text, and nothing past the viewport
