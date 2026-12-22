# Panel guidelines

React 19 + Vite 8 + Tailwind 4 + React Compiler. Server calls go through `src/api/` (`openapi-fetch`).

## Checks

- Dev server: `pnpm dev` (panel on `:5173` + fake node on `:4180`, auto-signed in). Keep product CSS in `src/index.css` (`src/panel.css` only imports it for the build).
- Static & unit: `pnpm check` (format, recipe schema check, oxlint, typecheck, fallow, vitest).
- Browser E2E: `pnpm test:e2e`. Tags: untagged = desktop, `@phone` = phones, `@mobile` = desktop + phone, `@touch` = Pixel, iPhone.

## Start from shared components

Reuse or extend `src/ui/` wrappers instead of writing screen-local variants. Keep vendor primitives (`ui/shadcn/`, `ui/reui/`, `@base-ui/react`) inside `src/ui/`.

| Need                                   | Component                                                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Screen frame, header, section tabs     | `Page` (`src/ui/Page.tsx`), `ScreenHeader`, `SectionNav`                                                                       |
| Card group, header & rows              | `Group` / `GroupHead` (`src/ui/Group.tsx`), `Card` (`src/ui/Card.tsx`)                                                         |
| Full-bleed tool (console, logs, files) | `Pane` + `PaneBar` (`src/ui/Card.tsx`), `Page pane`                                                                            |
| Settings forms & rows                  | `SettingsForm`, `FieldRow`, `SliderRow`, `WideRow`, `useUnsaved`                                                               |
| Typed multi-value inputs               | `ValueList`, `PairList` (`src/ui/ValueList.tsx`)                                                                               |
| Actions & menus                        | `Button`, `GatedButton`, `AddButton`, `Menu`, `Toolbar`, `RemoveButton`                                                        |
| Dialogs, sheets & disclosures          | `Dialog`, `FormSurface`, `ConfirmDialog`, `DialogCancel`, `LogSheet`, `Disclosure`, `FoldGlyph`                                |
| Copyable values                        | `CopyValue` (`src/ui/CopyValue.tsx`)                                                                                           |
| Notices, empty & error states          | `Callout`, `EmptyState`, `ProblemBanner`, `Toaster`                                                                            |
| Code & log views                       | `CodeArea` (`src/ui/CodeArea.tsx`), `useLogLook` (`src/console/LogView.tsx`)                                                   |
| Projects, servers & permissions        | `ProjectIcon` / `lookOf`, `UnitState` (`StateBadge` / `StatePill`, `cardOf`), `ServerTree`, `PermissionOutline`, `FoldSection` |

## Shells, layout & touch

- **Two shells:** `public/boot.js` sets `data-shell` before first paint (phone below `48rem` wide or touchscreen below `31.25rem` tall; desktop otherwise, including iPads and touch laptops). Use `phone:` / `desk:` and `useShell()` for chrome, never `md:`. Keep one component tree across shell changes so drafts survive rotation/resize.
- **Responsive rules:** content density follows width (`sm:`, `lg:`, container queries); touch targets follow primary pointer (`pointer-coarse:` = 44px; mouse/trackpad = compact).
- **Screen rhythm:** every screen uses `Page` (default `100rem` max width, `width="form"` = `46rem` for settings, `pane` for full-bleed tools on phones). Keep `PendingFor` on headers while loading/failing. Cards hold rows only; titles, counts, filters and actions sit above in `GroupHead`.
- **Keyboard & safe areas:** `src/ui/viewport.ts` tracks `--vv-top`, `--vv-height`, `--kb` and `data-keyboard`. Anything floating at the bottom edge must register its height in `--floor` (`src/styles/dock.css`); screens claiming the bottom edge mark `data-dockless`.

## Navigation & history

- **Phone dock:** destinations only (Fleet, Activity, Recipes, Settings + Jump). No menu drawer; give new features a place on a screen.
- **History semantics:** opening a deeper screen pushes; switching sections (`SectionNav`) replaces (`<Link replace>`); header back arrow goes Up (`<Link up to={parent}>`). Back closes open sheets/dialogs/menus first via `useBackDismiss`.
- **Settings:** `settingsNav(me, org)` (`src/navigation/SettingsNav.tsx`) drives both the desktop sidebar drill-in and the phone `/settings` hub. Settings pages have no internal tabs.
- **Shared dialogs:** dialogs reachable from multiple shells/places open via `useShellDialog` (`src/navigation/ShellDialogs.tsx`), never mounted inside a shell-specific sidebar or list.

## Interaction & visual rules

- **Settings & editing:** in-place edits go in `SettingsForm` (no local Save button; saved through `useUnsaved` pill). Creating/editing a single list item uses a dialog with its own submit. Show read-only settings as plain values, never disabled controls; hide unauthorised add/invite buttons via `AddButton`.
- **Overlays & folds:** `Dialog` is always a sheet on phones (closes only via header `×`; use `DialogCancel` so Cancel hides on sheets). Put fold padding/borders inside `Disclosure` panels so header rows never jump; use `holdTop` when dialog content changes height.
- **Motion:** share `ease-panel` / `var(--ease-panel)` (`PANEL_EASE` in `src/ui/motion.ts`): `150ms` (`--duration-pop`) for menus, popovers, tooltips and dialogs, `250ms` for sidebars and sheets, `300ms` for folds, `200ms` for fold chevrons and floating footers. Transform and opacity only, never looping. Dialogs and sheets mounted open still come and go (`useExitGhost`); a block taken off a page leaves with `leaveInPlace`.
- **Copy & remove:** `CopyValue` is the only copyable-value affordance (`long="unfold" | "wrap" | "frame"`). Use `RemoveButton` / trash icon for destructive removal; reserve `×` for closing, clearing, or unchecking.
- **Phone open file:** opens as its own screen via `FileBar` / `PushedBar` (`src/files/FilePath.tsx`) with independent text scroll, `EditorActions` foot after first edit, and single-row `typingKeys` bar above the soft keyboard.
- **Server state & Imprimé:** read status once via `UnitState` and highlight rows with `cardOf`. Keep Imprimé print off tables, logs, and form fields; keep state/project colours independent of `data-imprime` palettes.

## Automated enforcement

Don't duplicate linted details here — CI enforces them directly:

- **Oxlint (`oxlint/`, `.oxlintrc.json`):** `no-restricted-imports` (bans raw overlay primitives and `*Variants` outside `ui/`), `no-width-keyed-target-size`, `panel-button`, `panel-tone`, `panel-surface`, `panel-dialog`, `panel-copy-value`, `panel-remove`, `panel-motion`, `panel-viewport`, `no-native-title-tooltip`, `@shadcn/lint`.
- **Playwright probes (`e2e/`):** when adding a screen, fold, or state, register it in:
  - `e2e/rhythm.spec.ts` — alignment, heading scale, gaps, table head heights, truncation, filter/toggle stability
  - `e2e/motion.spec.ts` — frame-by-frame fold and dialog stability (normal + reduced motion)
  - `e2e/touch.spec.ts` — 44px touch targets and non-overlapping hitboxes on phones
