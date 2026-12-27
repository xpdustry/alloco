import type { Catalog, Ids } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { paths } from "../navigation/routes.ts";
import { ProjectTile } from "../projects/projectGlyphs.ts";
import { cardOf } from "../server/ServerCard.ts";
import { PhoneServerReadings } from "../server/ServerReadings.ts";
import { isRunning, needsAttention, viewOf } from "../server/unitView.ts";
import { StatusDot, type Tone } from "../ui/Badge.ts";
import { PlainButton } from "../ui/Button.ts";
import { Card } from "../ui/Card.ts";
import { cn } from "../ui/cn.ts";
import { Folding } from "../ui/Fold.ts";
import { plural } from "../ui/format.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { UnitTile } from "../ui/recipeIcons.ts";
import { StatePill } from "../ui/UnitState.ts";
import { attentionTone, stoppedOnPurpose, type Summary } from "./fleetView.ts";
import {
  Highlight,
  isDimmed,
  PinnedIcon,
  ProjectActions,
  ProjectFailure,
  type ProjectOptions,
  SEGMENT,
} from "./ProjectEntry.ts";
import { ProjectCount, ProjectReadings } from "./ProjectReadings.ts";

const skeleton = (className: string) =>
  cn("block animate-pulse rounded-md bg-muted motion-reduce:animate-none", className);

const Count = <M>(h: Html.H<M>, tone: Tone, text: string) =>
  h.span
    .key(text)
    .class("inline-flex items-center gap-1.5")
    .children(StatusDot(h, tone, "size-1.5"), text);

/** The line under the organisation's name, or its place while the servers load. */
export const PhoneCounts = <M>(h: Html.H<M>, summaries: ReadonlyArray<Summary> | null) => {
  if (summaries === null) return [h.span.class(skeleton("h-3 w-28 bg-foreground/15"))];
  const failed = summaries.filter(({ read }) => read === "failed").length;
  const loading = summaries.filter(({ read }) => read === "loading").length;
  const units = summaries.flatMap((summary) => summary.units);
  if (units.length + failed + loading === 0) return ["No servers yet"];
  const running = units.filter(isRunning).length;
  const issues = units.filter(needsAttention);
  const stopped = units.filter(stoppedOnPurpose).length;
  const counted = running + (issues.length > 0 ? issues.length : stopped);
  const of = counted < units.length ? ` of ${units.length}` : "";
  return [
    units.length > 0 ? Count(h, running > 0 ? "ok" : "idle", `${running}${of} running`) : null,
    issues.length > 0
      ? Count(h, attentionTone(issues) ?? "warn", plural(issues.length, "issue"))
      : stopped > 0
        ? Count(h, "idle", `${stopped} stopped`)
        : null,
    loading > 0
      ? h.span
          .key("loading")
          .class("text-foreground/75")
          .children(`${plural(loading, "project")} still loading`)
      : null,
    failed > 0
      ? h.span
          .key("failed")
          .class("text-warning-foreground")
          .children(`${plural(failed, "project")} failed to load`)
      : null,
  ];
};

interface Incident {
  readonly unit: Catalog.Unit;
  readonly project: Catalog.Project;
  readonly danger: boolean;
  readonly detail: string;
}

const incidentsOf = (summaries: ReadonlyArray<Summary>): ReadonlyArray<Incident> =>
  summaries
    .flatMap(({ project, units }) =>
      units.filter(needsAttention).map((unit) => {
        const { tone, label } = viewOf(unit);
        const cause = unit.runtime.cause?.trim() ?? "";
        return { unit, project, danger: tone === "danger", detail: cause === "" ? label : cause };
      }),
    )
    .toSorted((a, b) => Number(b.danger) - Number(a.danger));

const IncidentRow = <M>(h: Html.H<M>, orgId: Ids.OrgId, incident: Incident) =>
  Link(h, paths.server(incident.unit.id, "overview", orgId))
    .key(incident.unit.id)
    .class(
      "flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left focus-ring-inset transition-colors not-last:border-b",
      incident.danger
        ? "border-destructive-border bg-destructive-surface text-destructive-foreground active:bg-destructive/20"
        : "border-attention/30 bg-attention/12 text-attention active:bg-attention/20",
    )
    .children(
      Icon(h, "alert", "size-4.5"),
      h.div
        .class("min-w-0 flex-1")
        .children(
          h.div
            .class("truncate text-sm")
            .children(
              h.span.class("font-semibold").children(incident.unit.name),
              " ",
              h.span.class("font-normal opacity-90").children(incident.detail),
            ),
          h.div.class("mt-0.5 truncate text-xs text-foreground/75").children(incident.project.name),
        ),
      h.span.class("shrink-0 text-xs font-medium").children("Inspect"),
      Icon(h, "chevronRight"),
    );

const INCIDENTS_SHOWN = 2;

export const IncidentStrip = <M>(
  h: Html.H<M>,
  options: {
    readonly orgId: Ids.OrgId;
    readonly summaries: ReadonlyArray<Summary>;
    readonly open: boolean;
    readonly onToggle: (open: boolean) => M;
  },
) => {
  const { orgId, open } = options;
  const incidents = incidentsOf(options.summaries);
  const rest = incidents.slice(INCIDENTS_SHOWN);
  return incidents.length === 0
    ? null
    : h.section
        .key("incidents")
        .class("mb-5")
        .attr("aria-label", "Incidents")
        .children(
          Card(h).children(
            incidents.slice(0, INCIDENTS_SHOWN).map((incident) => IncidentRow(h, orgId, incident)),
            rest.length === 0
              ? null
              : Folding(h, {
                  key: "rest",
                  open,
                  onToggle: (next) => options.onToggle(next),
                  view: (fold) =>
                    fold
                      .root(h.div)
                      .children(
                        fold
                          .panel(h.div.attr("data-slot", "disclosure-panel"))
                          ?.children(
                            h.div(
                              h.div.children(
                                rest.map((incident) => IncidentRow(h, orgId, incident)),
                              ),
                            ),
                          ),
                        fold
                          .trigger(
                            PlainButton(h).class(
                              "flex min-h-10 w-full items-center justify-center gap-1.5 border-t border-attention/25 bg-attention/8 px-4 text-xs font-medium text-attention focus-ring-inset active:bg-attention/15",
                            ),
                          )
                          .children(
                            open
                              ? "Show fewer incidents"
                              : `Show ${plural(rest.length, "more incident")}`,
                          ),
                      ),
                }),
          ),
        );
};

const Health = <M>(h: Html.H<M>, options: ProjectOptions<M>) => {
  const { units, read } = options.shown.summary;
  if (read === "failed") return null;
  if (read === "loading")
    return h.div
      .class("flex h-4 items-center")
      .children(
        h.span.class("sr-only").children("Loading servers"),
        h.span.class(skeleton("h-1.5 w-22 rounded-full")),
      );
  if (units.length === 0)
    return h.div.class("text-2xs text-muted-foreground").children("No servers");
  const issues = units.filter(needsAttention).length;
  return h.div.class("flex items-center gap-2 text-2xs leading-4 tabular-nums").children(
    h.div
      .class("flex h-1.5 max-w-22 min-w-0 flex-1 gap-0.5")
      .attr("aria-hidden", "true")
      .children(
        units.map((unit) => {
          const { tone } = viewOf(unit);
          return h.span
            .key(unit.id)
            .class(
              cn(
                "min-w-0 flex-1 rounded-full",
                SEGMENT[tone],
                isDimmed(options.shown, unit) && "opacity-20",
              ),
            )
            .attr("data-health", tone);
        }),
      ),
    ProjectCount(h, {
      key: `count-${options.shown.summary.project.id}`,
      props: { units, tone: attentionTone(units), phone: true },
    }),
    issues > 0 ? h.span.class("sr-only").children(plural(issues, "issue")) : null,
  );
};

const FoundServer = <M>(
  h: Html.H<M>,
  unit: Catalog.Unit,
  icon: string | null,
  { orgId, needle }: ProjectOptions<M>,
) => {
  const { tone, highlight } = cardOf(unit);
  const cause = needsAttention(unit) || tone === "busy" ? (unit.runtime.cause?.trim() ?? "") : "";
  return h.li.key(unit.id).children(
    Link(h, paths.server(unit.id, "overview", orgId))
      .class(
        cn(
          "flex min-h-12.5 items-center gap-2.5 px-4 py-1.5 focus-ring-inset active:bg-accent max-[23rem]:gap-1.5",
          highlight,
        ),
      )
      .children(
        UnitTile(
          h,
          unit,
          icon,
          cn("mx-0.75 size-7.5 rounded-lg", tone === "idle" && "opacity-60 grayscale"),
        ),
        h.div
          .class("grid min-w-0 flex-1 justify-items-start gap-0.5")
          .children(
            h.div
              .class("max-w-full truncate text-sm leading-4.5 font-semibold")
              .children(Highlight(h, unit.name, needle)),
            StatePill(h, unit),
            cause === ""
              ? null
              : h.div.class("max-w-full truncate text-xs text-muted-foreground").children(cause),
          ),
        PhoneServerReadings(h, { key: "readings", props: { unit } }),
        Icon(h, "chevronRight", "text-muted-foreground"),
      ),
  );
};

/** The filter's servers, or the search's own when it named the project too. */
const foundIn = <M>({ shown: { summary, only }, needle }: ProjectOptions<M>) =>
  only ??
  (needle === "" ? [] : summary.units.filter(({ name }) => name.toLowerCase().includes(needle)));

export const PhoneProjects = <M>(
  h: Html.H<M>,
  projects: ReadonlyArray<ProjectOptions<M>>,
  iconFor: (unit: Catalog.Unit) => string | null,
) =>
  Card(h).children(
    h.ul.class("divide-y divide-border/64").children(
      projects.map((options) => {
        const { shown, orgId, needle, pinned, onRetry } = options;
        const { summary } = shown;
        const { project, units, read } = summary;
        const found = foundIn(options);
        return h.li
          .key(project.id)
          .class("min-w-0")
          .children(
            h.div.class("flex items-center pr-1.5").children(
              Link(h, paths.project(project.id, "servers", orgId))
                .class(
                  "flex min-h-15.5 min-w-0 flex-1 items-center [--line-gap:0.25rem] gap-2.5 py-1 pr-1 pl-4 focus-ring-inset transition-colors active:bg-accent/40 max-[23rem]:gap-1.5",
                )
                .children(
                  ProjectTile(
                    h,
                    project,
                    "size-9 rounded-xl ring-1 ring-current/15 ring-inset [&_svg]:size-5",
                  ),
                  h.div
                    .class("grid min-w-0 flex-1 gap-1")
                    .children(
                      h.div
                        .class("flex min-w-0 items-center gap-1.5")
                        .children(
                          h.span
                            .class("truncate text-sm leading-4.5 font-semibold")
                            .children(Highlight(h, project.name, needle)),
                          pinned ? PinnedIcon(h, "size-3") : null,
                        ),
                      Health(h, options),
                    ),
                  read === "loading"
                    ? h.span.class(skeleton("h-8 w-25 shrink-0"))
                    : units.length === 0
                      ? null
                      : ProjectReadings(h, {
                          key: `readings-${summary.project.id}`,
                          props: { units, look: "phone" },
                        }),
                ),
              ProjectActions(h, options, "phone"),
            ),
            read === "failed"
              ? h.div
                  .key("problem")
                  .class("px-4 pb-3")
                  .children(ProjectFailure(h, summary, onRetry))
              : null,
            found.length === 0
              ? null
              : h.ul
                  .key("found")
                  .class("divide-y divide-border/64 border-t border-border/64")
                  .attr("aria-label", `Matches in ${project.name}`)
                  .children(found.map((unit) => FoundServer(h, unit, iconFor(unit), options))),
          );
      }),
    ),
  );

const ROWS_GUESSED = 3;

/**
 * Nothing to read or press shows before incidents are known, because they push the rest down.
 * Its lines stand where `Projects` puts them, on as many rows as there are projects once known.
 */
export const FleetPlaceholder = <M>(h: Html.H<M>, projects: number | null) =>
  h.div
    .key("placeholder")
    .class("flex flex-col gap-3")
    .attr("role", "status")
    .children(
      h.span.class("sr-only").children("Loading servers…"),
      projects === 0
        ? null
        : h.div
            .class("flex flex-col gap-2")
            .attr("data-slot", "skeleton")
            .children(
              h.div
                .class("flex h-9 items-center gap-3")
                .children(
                  h.div.class(skeleton("size-8 rounded-lg")),
                  h.div.class(skeleton("h-4 w-20")),
                ),
              h.div
                .class("flex gap-2")
                .children(
                  h.div.class(skeleton("h-9 flex-1 rounded-lg")),
                  h.div.class(skeleton("size-9 rounded-lg")),
                ),
            ),
      Card(h).children(
        h.div
          .class("divide-y divide-border/64")
          .children(
            Array.from({ length: projects ?? ROWS_GUESSED }, (_, row) =>
              h.div
                .key(`${row}`)
                .children(
                  h.div
                    .class("flex min-h-15.5 items-center gap-2.5 py-1 pr-12.5 pl-4")
                    .children(
                      h.div.class(skeleton("size-9 rounded-xl")),
                      h.div
                        .class("grid flex-1 gap-1")
                        .children(
                          h.div
                            .class("flex h-4.5 items-center")
                            .children(
                              h.div.class(skeleton(cn("h-3.5", row % 3 === 1 ? "w-28" : "w-20"))),
                            ),
                          h.div
                            .class("flex h-4 items-center")
                            .children(h.div.class(skeleton("h-1.5 w-22 rounded-full"))),
                        ),
                      h.div.class(skeleton("h-8 w-25 shrink-0")),
                    ),
                ),
            ),
          ),
      ),
    );
