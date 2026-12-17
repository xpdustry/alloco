# Designing the Alloco panel

Run `pnpm dev:panel` from the repository root and visit [the playground](http://127.0.0.1:5173/design.html).
The page uses the panel's React components with [local fixtures](src/design/samples.ts). Try changing
the palette, filtering for `survival` and pressing Enter. Closing the details should bring you back
to the same list. No sign-in or running Alloco node is required.

On desktop, **Phone preview** opens the [phone experience](src/design/MobilePreview.tsx) at
320, 390 or 430 CSS pixels. Preview starts in Fleet. Open mindustry to check the eleven-server
list, observability to compare failures or auth for an empty project. Jump searches across
projects. The project magnifier filters the current list. Use the P menu to change the palette
or open a component section. Console output, activity and project access are fixtures.

The frame follows explicit desktop project, section and palette choices. Inside the frame, try
independent interactions until one of those choices changes. Check touch, safe areas and the
software keyboard on a mobile browser too.

The playground is a separate Vite entry. Keep the product entry on [panel.css](src/panel.css)
so Tailwind skips playground-only utilities. The panel and playground default to Deep Obsidian.
The panel remembers the theme in this browser. The playground keeps its selection separate.
Use the shared project icons, unit symbols and dock styles in both.

## Start with the task

Who has access, what are they trying to do and how will they know it worked? Check the current
screen and the shared components before drawing another variant. A friend invited to one game
should see the game and its permitted actions. A fleet operator needs to scan many servers and
know exactly which one a command will affect.

| Need                                 | Start here                                                                                                    | Check                                                                                                          |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Identify a project                   | [ProjectIcon and ProjectGlyph](src/projects/ProjectIcon.tsx), [look](src/projects/look.ts)                    | Keep the name visible. Use a tinted tile on a row and a bare glyph in dense navigation.                        |
| Show a server                        | [KindTile, unitView and StateBadge](src/units/UnitState.tsx)                                                  | Keep type, lifecycle and resource usage distinct. A running process does not establish that players can join.  |
| Show load                            | [Meter](src/ui/Meter.tsx), [Usage](src/ui/Usage.tsx)                                                          | Label the value and units. Use the existing thresholds for that metric. Missing readings need their own state. |
| Filter a list                        | [QuickFilter](src/ui/QuickFilter.tsx)                                                                         | `/` focuses the local filter. Show the result count, a clear action and a useful no-match state.               |
| Edit a value                         | [Field, Input, Select, Checkbox](src/ui/Field.tsx), [ResourceSlider](src/ui/ResourceSlider.tsx)               | Wire the field ID and description. Keep the entered value when validation fails.                               |
| Edit an organisation budget          | [BudgetFields](src/org/BudgetFields.tsx)                                                                      | Keep the exact value beside the rail and centre Unlimited below. Preserve the last amount during editing.      |
| Run an action                        | [Button](src/ui/Button.tsx), [Menu](src/ui/Menu.tsx), [CopyButton](src/ui/CopyButton.tsx)                     | Name the action and target. Use loading for pending work, and explain why an unavailable action is disabled.   |
| Open details or ask for confirmation | [Dialog](src/ui/Dialog.tsx), [ConfirmDialog](src/ui/ConfirmDialog.tsx)                                        | Focus the intended control and return focus on dismissal. Keep irreversible actions explicit.                  |
| Explain an outcome                   | [EmptyState](src/ui/EmptyState.tsx), [ProblemBanner](src/ui/ProblemBanner.tsx), [Toaster](src/ui/Toaster.tsx) | Separate an empty project from an unsuccessful search or failed read. A retry belongs beside the failure.      |

Use the panel wrappers in feature code. If a capability is missing, extend the closest shared
component and add an example that demonstrates the new behaviour. Keep vendor primitives in
their existing layers. The playground should import the same component as the product.

## Imprimé

- **Palette.** [The opt-in tokens](src/styles/palettes.css) cover surfaces, focus, brand accents and
  print inks. Set `data-imprime` to `bissap`, `braise` or `lagune` on the document root so portalled
  dialogs inherit the palette. Deep Obsidian uses the root defaults.
  The [artwork](src/ui/imprime.css) keeps its own
  fallback inks. Project colours, state, attention and chart colours stay independent. Check
  warnings in every palette.
- **Pattern.** [Imprime](src/ui/Imprime.tsx) uses four compositions of curved plantain cuts and
  concentric lines. Pass the project ID and look together. The ID selects the layout and the
  icon colour tints the centre cuts. Keep the theme colours at the edges and throughout the
  print for Neutral or workspace headers. Keep the name on the quiet edge. Leave tables, logs,
  fields and tiny icons free of print.
- **Type and spacing.** Use the [panel theme](src/index.css). Figtree carries headings, labels and
  prose. Use Paper Mono for addresses, identifiers and commands, and tabular figures for readings.
  Start with 16 px card padding, 8 px between related controls and 16–24 px between groups.
  On narrow screens give the name room before hiding a secondary reading.
- **Tabs and card headers.** Nothing should jump when the section changes. Use
  [PageTabs](src/ui/Tabs.tsx) for a page's sections. It keeps 16 px above and below the tabs, so
  never pull a section up with a negative margin. Pass a control that shares the row as `aside`.
  Start a card with [CardHeader or HeaderBar](src/ui/Card.tsx). One row is 48 px tall on desktop
  (including touchscreens) and 56 px on phones. Don't give a header its own height or block
  padding. A description or a wrapped filter can make it taller.
- **Editors.** [CodeArea](src/ui/CodeArea.tsx) paints its own opaque paper and line numbers from
  the surface it sits on, so long lines never show through. A new kind of surface sets `--surface`
  to its background. Add `editor-plain` when the editor fills a card. Reach Find from a visible
  menu and line wrapping from a toggle beside it, not only a shortcut. File text and logs start
  unwrapped until the browser turns wrapping on. Keep a file's wrap toggle in sight on phones too;
  move Pin into the file's menu instead so the name keeps its room.
- **Icons.** Use [Icon](src/ui/Icons.tsx) and the project and server helpers. The panel uses Lucide for actions and shared solid symbols for games, services and databases.
  Pass the project ID and name to `lookOf`. Saved choices take precedence over suggestions. Judge a terminal action at 15–16 px and a navigation icon at 20 px. Avoid fine
  detail that disappears at those sizes. Give icon-only buttons an accessible name.
- **Motion.** Keep row order stable while a target is being selected. Use motion to explain a
  change of place or state. Honour reduced motion. Give translucent controls a readable fallback.

## Server state

Read the state once through [UnitState](src/units/UnitState.tsx). Use `StateBadge` for desktop
rows and `StatePill` for compact phone rows. A label stays visible even when colours are unavailable.
Apply [cardOf](src/units/card.ts) highlight classes to the whole interactive row, including its
readings. A halted server gets a red tint and an unexpected stop gets amber. An intentional stop
stays neutral. A high RAM reading colours the reading itself. Keep keyboard focus visible across
the same area that responds to a click.

## Navigation

| Surface      | Desktop                                                                                        | Phone                                                                                                            |
| ------------ | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Destinations | Sidebar for Fleet, Activity, projects and pins                                                 | Floating pill for Fleet and Activity. Keep the selected destination visible.                                     |
| Jump         | Header launcher for the [global palette](src/navigation/Palette.tsx), with Ctrl or Command + K | Separate search button to the right of the pill. Opening a dialog should leave the current destination selected. |
| Local work   | Filter, sort and change view in the list toolbar                                               | Use lists on phones. Keep search with the list and let the last row scroll clear of the dock.                    |

On a project, keep Servers and Activity in the phone dock. More opens the remaining sections
the person can access and shows the current section after selection. Mount the dock outside the
scrolling content so an address or row underneath cannot take its taps. Fall back to the Fleet
dock if the project disappears.

For a dense project, check all 11 Mindustry servers at 390 × 844 and 1440 × 900. On phones,
the name opens the server, the chevron reveals the address and traffic, and the terminal opens
Console or Logs according to the server's command support. Keep the final expanded row above
the dock. On desktop, default to the table where it fits and respect saved card preferences.
Filter by state using the same definitions as Fleet. Keep the attention count visible and
the sort order stable as readings arrive.

Preserve the distinction between changing servers and going Back. Switching servers in Console
keeps Console and drops the old run selection. Back can restore the exact prior URL.

## Open, reveal and dismiss

Use [FormSurface](src/ui/FormSurface.tsx) for a single submit action and
[Dialog](src/ui/Dialog.tsx) for other tasks. They choose the surface when it opens. The
same form keeps its draft, focus and scroll position when the device rotates. On phones,
[BottomSheet](src/ui/BottomSheet.tsx) owns swipe dismissal, keyboard clearance and safe
areas. Jump and global Search use its search size so the input stays put on handoff.
Keep destructive decisions in [ConfirmDialog](src/ui/ConfirmDialog.tsx) and long log
readers in [LogSheet](src/ui/LogSheet.tsx) to use the full screen height.

Use [Disclosure](src/ui/Disclosure.tsx) for inline detail. Keep its Trigger and Panel in
the tree, with padding inside the Panel. The panel animates both ways and respects
reduced motion. Keep action buttons and links separate from the trigger. Where a whole
row opens, test its empty space as well as its caption. Keep drafts above the panel or
use `keepMounted`, and reveal errors before asking someone to correct them.

The panel lint rules catch direct primitive imports and hand-built replacements. Use
`checkTaskSurface` in browser tests for dialog and sheet geometry, focus and input size.
Exercise both motion settings, dismissal with a pending change, and Escape from a filter
with text before Escape from its host.

## Compact controls and console continuity

Group compact actions in [Toolbar](src/ui/Toolbar.tsx). Each button inside uses
`size="toolbar"` or `size="toolbar-icon"` on Button or GatedButton.
They share a 32 px visible height and reserve room for 44 px touch targets. For a custom
control like Time range, use `data-compact-control` inside a row with room for its full hit area. Keep
the hover, pressed and focus treatments on the visible control. Leave clear space between
a copy value and the next action.

Use [useLogLook](src/console/LogView.tsx) for output and previews. Lines start unwrapped.
Keep a healthy connection quiet. Show connection problems and keep the way back from a saved
run visible. On phones, keep Switch and Power available on Logs. An interactive Console uses
the command bar in the footer and a separate Power button beside the header status.

## Verify the change

1. Try the real component in the playground. Check mindustry's 11 rows, cloud's busy state,
   observability's long name and halted server, and auth's empty list. Change palettes while
   keeping the same project selected.
2. Check keyboard, touch and narrow widths. Start at 320 and 390 CSS pixels and a desktop
   viewport. Test focus return, wrapping, keyboard occlusion and any fixed controls.
3. For product changes, follow the journey on the actual panel too. Exercise a restricted
   role and a failed request. The playground cannot establish server behaviour or permissions.
4. Compare adjacent screens at the same width. For server changes, switch between Overview,
   Console on a game and Logs on a service. Inspect a long line, a saved run and a reconnect.
   Compare each control at rest, pressed and keyboard-focused. Tap outside the painted edge on
   each side and confirm that the intended button receives the tap. The
   [compact target check](e2e/compact.ts) exercises this in Chromium.
5. Cover state and validation in unit tests and interaction logic in DOM tests. Use Playwright
   for real layout, touch, browser APIs and flows that cross the panel and node. Prefer a shared
   check or an assertion on an existing journey. Untagged tests run on desktop, `@phone` on
   phones and `@mobile` on both. Use both when the interaction differs between them.
6. Include screenshots of the affected states and a short recording when motion matters.
   Run the panel checks below from the root. To debug a single flow with a trace, run
   `pnpm --filter @alloco/panel exec playwright test -g "part of the name" --trace on`.
   CI retains traces on failure.

```sh
pnpm --filter @alloco/panel gen:api
pnpm typecheck:panel
pnpm exec vitest run packages/panel/src
pnpm build:panel
pnpm test:e2e
```
