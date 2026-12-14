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
so Tailwind skips playground-only utilities. The shipped panel still uses Warm Obsidian.
Imprimé is the direction for new work. The playground exercises its palettes and prints. The
navigation and icon guidelines below describe the intended design as the panel adopts it.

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
  dialogs inherit the palette. Bissap is the playground default. Select Warm Obsidian to remove the
  override and compare the shipped panel colours. The [artwork](src/ui/imprime.css) keeps its own
  fallback inks. Project colours, state, attention and chart colours stay independent. Check
  warnings in every palette.
- **Pattern.** [Imprime](src/ui/Imprime.tsx) uses four compositions of curved plantain cuts and
  concentric lines. Pass the same stable project ID to a project and its server headers. Omit it
  for the workspace. Repeats are fine. Keep the name on the quiet edge. Leave tables, logs,
  fields and tiny icons free of print.
- **Type and spacing.** Use the [panel theme](src/index.css). Figtree carries headings, labels and
  prose. Use Paper Mono for addresses, identifiers and commands, and tabular figures for readings.
  Start with 16 px card padding, 8 px between related controls and 16–24 px between groups.
  On narrow screens give the name room before hiding a secondary reading.
- **Icons.** Use [Icon](src/ui/Icons.tsx) and the project and server helpers. The panel currently
  uses Lucide. Solar controls and simplified solid unit symbols are candidates for the shared
  icon layer. Judge a terminal action at 15–16 px and a navigation icon at 20 px. Avoid fine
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
| Local work   | Filter, sort and change view in the list toolbar                                               | Keep project-scoped search with the server list. Let the last row scroll clear of the floating controls.         |

Preserve the distinction between changing servers and going Back. Switching servers in Console
keeps Console and drops the old run selection. Back can restore the exact prior URL.

## Verify the change

1. Try the real component in the playground. Check mindustry's 11 rows, cloud's busy state,
   observability's long name and halted server, and auth's empty list. Change palettes while
   keeping the same project selected.
2. Check keyboard, touch and narrow widths. Start at 320 and 390 CSS pixels and a desktop
   viewport. Test focus return, wrapping, keyboard occlusion and any fixed controls.
3. For product changes, follow the journey on the actual panel too. Exercise a restricted
   role and a failed request. The playground cannot establish server behaviour or permissions.
4. Keep a regression test for the interaction. Include screenshots of the affected states
   and a short recording when motion matters. Run the existing panel checks from the root.

```sh
pnpm --filter @alloco/panel gen:api
pnpm typecheck:panel
pnpm exec vitest run packages/panel/src
pnpm build:panel
```
