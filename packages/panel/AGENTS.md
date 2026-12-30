# Panel

`effect/ui` and `effect/ui/kit` on Vite 8 and Tailwind 4. `bun run dev` in the repo root starts the panel on `:5173` with a fake node, signed in.

## Where things are

| What                         | Where                                                                                                |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- |
| Entry and lazy screens       | `src/App.ts`. Load a screen with `Component.lazy`, and list it in `SCREENS` (`src/shell/screens.ts`) |
| Server reads and writes      | `src/api/PanelApi.ts`, `src/api/follows.ts`, `src/api/eventTopics.ts`                                |
| Shared RBAC & access UI      | `src/access/` (roles, gates UI, budgets, shared org/node/account helpers)                            |
| Server screen & sections     | `src/server/` (`ServerScreen.ts`, `network/`, `settings/`), shared `src/variables/`, `src/volumes/`  |
| Settings pages               | `src/shell/settingsPages.ts`, for the desktop sidebar and the phone's `/settings`                    |
| Dialogs opened from anywhere | `ask` in `src/shell/ShellDialogs.ts` (`GlobalDialogs.ts`). Never mount one inside a sidebar or list  |
| DOM code without a view      | `src/browser/`                                                                                       |
| Styles                       | `src/styles.css`, `src/styles/`                                                                      |
| Lint rules                   | `panel*` in `oxlint/`, and the allowed kit imports in `.oxlintrc.json`                               |
| Bundle budgets               | `scripts/bundleBudget.ts`                                                                            |

## Use these first

Extend a wrapper in `src/ui/` before you write a new one. Screens may import only a few parts of the kit.

| Need                                   | Component                                                                                                                         |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Screen frame, header, section tabs     | `Page`, `ScreenHeader` (`src/ui/Page.ts`), `SectionNav`                                                                           |
| Card group, header & rows              | `Group` / `GroupHead` (`src/ui/Group.ts`), `Card` (`src/ui/Card.ts`)                                                              |
| Full-bleed tool (console, logs, files) | `Pane` + `PaneBar` (`src/ui/Card.ts`), `Page` with `pane`                                                                         |
| Part of a screen that is still loading | `ReadState`, `PendingBlock`, `LazyPending`, or `Awaited` (`src/ui/Awaited.ts`) for a permission. Each sets `data-awaited`         |
| Edits of something already saved       | `settingsForm`, `makeFormDialog`, or `formDraft` (`src/ui/formDraft.ts`) in your own                                              |
| Settings forms & rows                  | `TextRow`, `SwitchRow`, `SelectRow`, `ControlRow`, `WideRow` (`src/ui/FormRows.ts`), `holdUnsaved`                                |
| Typed multi-value inputs               | `ValueList` (`src/ui/ValueList.ts`)                                                                                               |
| Actions & menus                        | `Button`, `GatedButton`, `Menu`, `ToolbarToggle`, `RemoveButton`                                                                  |
| Fields                                 | `TextField`, `SelectField`, `FilterField`, `ViewPicker`, `HiddenFileInput`                                                        |
| Dialogs, sheets & disclosures          | `Dialog`, `FormDialog`, `makeFormDialog`, `ConfirmDialog`, `makeConfirmAction`, `DialogCancel`, `Disclosure`, `Fold`, `FoldGlyph` |
| Fields, modes and rows that change     | `Glide` (`src/ui/Glide.ts`)                                                                                                       |
| Values a person takes out of the panel | `CopyValue` (`src/ui/CopyValue.ts`): addresses, DNS records, commands, secrets, links and IDs for the API                         |
| Every other value                      | `PlainValue` (`src/ui/PlainValue.ts`), or plain text                                                                              |
| Notices, empty & error states          | `Callout`, `InlineCallout`, `EmptyState`, `NotFound`, `ProblemBanner`, `ReadState`, `ListGroup`, `Notices`                        |
| The ends of a list                     | `MoreRow` (brings more of it), `NoMatch` (a filter hid every row, with the way back)                                              |
| Code & log views                       | `FileCodeEditor` (`src/files/CodeEditor.ts`), `src/console/LogLines.ts`                                                           |
| Projects, servers & permissions        | `UnitState` (`StateBadge` / `StatePill`), `PermissionOutline` (`src/access/`), `FoldSection`                                      |

## Easy to get wrong

- **Reads:** a read goes stale only through events. Spread `follows(...topics)` in the query, or `followsUnit` when it is about one server (`src/api/follows.ts`). `LiveEvents` turns events into those keys, so never invalidate by hand for a change on the node.
- **Failed reads:** failed or loading is not empty. Keep the last value with `retainedQueryValue`, and show failures with `ProblemBanner`.
- **Edits:** a form does not block because someone else saved. `formDraft` keeps the typed fields on top of the latest value and says what changed. Only an edit that is one whole thing blocks (a source, port ranges, a backup policy, the grants of a token).
- **Going places:** the shell keeps the last screen for up to 1.8 seconds, until the next one is whole. Meanwhile `src/shell/Rehearsal.ts` draws the next one out of sight, which fills the cache. A screen that does more than read when it opens stays out of `rehearsed`. List what a heading reads in `src/shell/arrivals.ts`, and provide those reads in `src/shell/Shell.ts`, not in the screen.
- **Loading:** a screen shows whole or not at all. The bar at the top runs until nothing in the screen or the sidebar has `data-awaited`, so set it on what a screen loads first. A node that takes longer than that gets spinners. Never draw a skeleton. Other spinners answer a press.
- **Phone or desktop:** `public/boot.js` picks the shell. Use `phone:` and `desk:` for the frame, never `md:`. Use `sm:`, `lg:` and container queries for how dense the content is. Keep one component tree, so a draft survives a rotation.
- **New pages:** the phone's dock has destinations only, and there is no menu drawer. Give a feature a place on a screen. Settings pages have no tabs of their own.
- **Layout:** a card holds rows only. Its title, count, filters and actions go above it, in `GroupHead`.
- **Back:** `Link` pushes for a deeper screen, `"section"` switches a tab, and `"up"` is the header's arrow. Back closes an open sheet, dialog or menu first, through `BackHolder`.
- **Bottom edge:** add the height of anything that floats there to `--floor` in `src/styles/dock.css`. A screen that needs the edge itself sets `data-dockless`.
- **Editing:** a change in place has no Save button. Hand it to the unsaved pill with `holdUnsaved`. One item of a list is edited in a dialog.
- **No permission:** show the plain value, not a disabled control, and leave out the add and invite buttons.
- **Messages:** a title says what happened, in a few words. Then at most two short sentences: what it means, and what to do. Then one main action, as a button or a link. Use names and `RelativeTime`, not IDs and timestamps. A permission is "can", not "may". A text and its button use the same word. A command stands in a `CopyValue` on its own line. Only the icon and the title have the tone's colour. A field error, a badge and a hint of one line need no box.
  - Before, all in yellow: "Incomplete files from restore op_bhgsmt since 2026-12-26 16:48 UTC. Servers and backups are blocked. Restore a backup or review with `alloco volume accept-files vol_2z800p`."
  - After: **The restore did not finish**, "Its servers stay stopped until you restore a backup.", and a "Restore a backup" button.
- **Text from the node:** a health check's `fix` is a list of steps, each a `text` or a `command`. Only our own code writes a `command`, with `InstallSettings.shellQuote` around what it fills in. A step that fails says what happened in `reason`, in a few words, and what to do in `rest`. What a program printed goes through `Printable.quoted`.
- **Beside an unfolding value:** a label on its line takes `copy-line`, and a table cell its own padding. Mark figures that repeat in every row with `data-columns`, so that the rhythm check compares them.
- **Folds:** put padding and borders inside the `Disclosure` panel, or the header row jumps.
- **Motion:** use `ease-panel` and the `--duration-*` values in `src/styles/panel.css`. Move only transform and opacity, and never loop. Never fade a screen, a tab or a section: a desktop cuts, a phone slides to a deeper screen and back. Height moves only through `Fold`, `Disclosure` and `Glide`.
- **What a press brings:** put fields and rows that come and go in a `Glide`, each with a key, and never one `Glide` inside another that changes with it. Set `reveals` on a control that should scroll to what it opens; folds already do. Give the focus a new place when the pressed button goes away. Sorts, filters, logs and errors show at once.
- **Imprimé:** keep the print off tables, logs and form fields. State and project colours do not follow the palette.

## Naming & structure

- Use `Server` in UI views, routes and folders (`src/server/`, `ServerScreen.ts`); keep `Unit` only at the API/wire boundary (`unitId`, `GetUnit`, `unit*Api.ts`).
- Role suffixes: `*Screen` for route entries (`src/shell/screens.ts`, `src/App.ts`), `Page` for layout frames (`ui/Page.ts`, `ScopedPage.ts`), `*Panel` for independently loaded surfaces, `*Tab` for tabs, `*Section` for settings groups, `*Dialog` / `*Sheet` for overlays, `*Draft` for form state, `*Api` for queries/commands, and `*Wording` for user-facing copy.
- Casing: `PascalCase.ts` for components, view functions, services and `Test*.ts` fixtures; `camelCase.ts` for helpers, drafts, copy, DOM utilities and `*Api` / `*Commands`.
- Layering: `src/ui/` is the lint-exempt kit wrapper boundary. Keep single-screen feature components out of `src/ui/`, and never import feature folders from `src/ui/` or `src/browser/`.
- Lazy chunks: preserve `Component.lazy(() => import(...))` boundaries when moving files, avoid feature barrel `index.ts` files, and update chunk filename matchers in `e2e/motion.spec.ts` when renaming lazy screens or panels.

## Tests

`*.test.ts` is for logic, `*.story.test.ts` for one component's update, `*.scene.test.ts` for a rendered view and `*.play.test.ts` for a whole flow. They have no DOM: layout, focus and scrolling belong in `e2e/`. `playwright.config.ts` explains the tags. `e2e/fleet/` has a fuller node, for many servers or live readings.

Add a new screen, fold, popup or state to the check that covers it:

| Check                      | What it looks at                                                                 |
| -------------------------- | -------------------------------------------------------------------------------- |
| `e2e/rhythm.spec.ts`       | Alignment, columns, headings, gaps, cut-off and unfolded text, emptied lists     |
| `e2e/messages.spec.ts`     | Messages: length, IDs, timestamps, commands, coloured text                       |
| `e2e/motion.spec.ts`       | Folds, dialogs and what a press brings, frame by frame                           |
| `e2e/touch.spec.ts`        | 44px targets that do not overlap, on phones                                      |
| `e2e/fleet/popups.spec.ts` | Tooltips and popovers at the edges and the middle, on desktop, phone and Firefox |
