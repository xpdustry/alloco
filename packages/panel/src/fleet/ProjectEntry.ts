import type { Catalog, Ids } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { paths } from "../navigation/routes.ts";
import { ProjectTile } from "../projects/projectGlyphs.ts";
import { ProjectMenu } from "../projects/ProjectMenu.ts";
import { viewOf } from "../server/unitView.ts";
import type { Tone } from "../ui/Badge.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Card } from "../ui/Card.ts";
import { cn } from "../ui/cn.ts";
import { HintLink } from "../ui/HintLink.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { attentionTone, type Shown, type Summary } from "./fleetView.ts";
import { ProjectCount, ProjectReadings } from "./ProjectReadings.ts";

export interface Rights {
  readonly canCreate: boolean;
  readonly canCustomize: boolean;
}

export interface ProjectOptions<M> {
  readonly shown: Shown;
  readonly orgId: Ids.OrgId;
  readonly needle: string;
  readonly pinned: boolean;
  readonly rights: Rights;
  readonly onRetry: M;
}

export const Highlight = <M>(h: Html.H<M>, text: string, needle: string) => {
  const at = needle === "" ? -1 : text.toLowerCase().indexOf(needle);
  return at < 0
    ? [text]
    : [
        text.slice(0, at),
        h.mark
          .class("rounded-xs bg-primary/30 text-foreground")
          .children(text.slice(at, at + needle.length)),
        text.slice(at + needle.length),
      ];
};

export const SEGMENT: Readonly<Record<Tone, string>> = {
  ok: "bg-success-foreground/75",
  busy: "animate-busy-pulse bg-info motion-reduce:animate-none",
  idle: "bg-muted-foreground/35",
  danger: "bg-destructive",
  warn: "bg-warning",
};

export const isDimmed = ({ only }: Shown, unit: Catalog.Unit) =>
  only !== null && !only.some(({ id }) => id === unit.id);

const HealthBar = <M>(h: Html.H<M>, { shown, orgId }: ProjectOptions<M>) =>
  h.div
    .key("health")
    .class("grid grid-health gap-x-0.5")
    .attrs({ role: "list", "aria-label": "Servers" })
    .children(
      shown.summary.units.map((unit) => {
        const { tone, label } = viewOf(unit);
        return h.span
          .key(unit.id)
          .attr("role", "listitem")
          .children(
            HintLink(h, {
              key: `server-${unit.id}`,
              props: {
                to: paths.server(unit.id, "overview", orgId),
                label: `${unit.name}, ${label}`,
                text: `${unit.name}, ${label.toLowerCase()}`,
                look: "group/server relative z-10 flex h-6 items-center rounded-sm focus-ring",
                // A segment is narrower than a finger, and the project's own list has the same link.
                attrs: { "data-touch-exempt": "equivalent" },
              },
              slots: {
                content: [
                  h.span
                    .class(
                      cn(
                        "h-2 w-full rounded-xs transition-transform group-hover/server:scale-y-125 motion-reduce:transition-none",
                        SEGMENT[tone],
                        isDimmed(shown, unit) && "opacity-20",
                      ),
                    )
                    .attr("data-health", tone),
                ],
              },
            }),
          );
      }),
    );

export const PinnedIcon = <M>(h: Html.H<M>, className = "size-3.5") =>
  Icon(h, "pin", cn("shrink-0 text-muted-foreground", className)).attrs({
    role: "img",
    "aria-label": "Pinned",
    "aria-hidden": undefined,
  });

export const ProjectFailure = <M>(h: Html.H<M>, summary: Summary, onRetry: M) =>
  summary.read === "failed"
    ? ProblemBanner(h, {
        title: "Could not load servers",
        raised: false,
        error: summary.error,
        retry: { onPress: onRetry, pending: summary.retrying },
      })
    : null;

export const ProjectActions = <M>(
  h: Html.H<M>,
  { shown, pinned, rights }: ProjectOptions<M>,
  look: "tile" | "phone",
) =>
  ProjectMenu(h, {
    key: `actions-${shown.summary.project.id}`,
    props: { project: shown.summary.project, pinned, ...rights, look },
  });

const TILE_ICON = "size-8 rounded-lg ring-1 ring-current/15 ring-inset";

const tileBody = <M>(h: Html.H<M>, options: ProjectOptions<M>) => {
  const { summary } = options.shown;
  if (summary.read === "failed")
    return [
      h.div
        .key("problem")
        .class("relative z-10")
        .children(ProjectFailure(h, summary, options.onRetry)),
    ];
  if (summary.read === "loading") return [Spinner(h, "m-auto")];
  if (summary.units.length === 0)
    return [h.p.class("text-xs text-muted-foreground").children("No servers")];
  return [
    HealthBar(h, options),
    ProjectReadings(h, { key: "readings", props: { units: summary.units, look: "tile" } }),
  ];
};

export const ProjectCard = <M>(h: Html.H<M>, options: ProjectOptions<M>) => {
  const { shown, orgId, needle, pinned } = options;
  const { project, units } = shown.summary;
  const tone = attentionTone(units);
  return Card(
    h,
    cn(
      "relative min-w-0 px-4 py-3.5 transition-colors",
      tone === "danger"
        ? "border-destructive/35 inset-shadow-none hover:border-destructive/50"
        : tone === "warn"
          ? "border-warning/35 inset-shadow-none hover:border-warning/50"
          : "hover:border-foreground/20",
    ),
  )
    .key(project.id)
    .children(
      h.div.class("flex items-center gap-2.5").children(
        ProjectTile(h, project, TILE_ICON),
        Link(h, paths.project(project.id, "servers", orgId))
          .class(
            "flex min-w-0 flex-1 text-base font-semibold tracking-heading outline-none after:absolute after:inset-0 after:z-1 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset",
          )
          .children(h.span.class("min-w-0 truncate").children(Highlight(h, project.name, needle))),
        pinned ? PinnedIcon(h) : null,
        ProjectCount(h, {
          key: `count-${shown.summary.project.id}`,
          props: { units, tone, phone: false },
        }),
        ProjectActions(h, options, "tile"),
      ),
      h.div.class("flex min-h-20 flex-1 flex-col pt-1.5").children(tileBody(h, options)),
    );
};

const ProjectRow = <M>(h: Html.H<M>, options: ProjectOptions<M>) => {
  const { shown, orgId, needle, pinned, onRetry } = options;
  const { summary } = shown;
  const { project, units, read } = summary;
  const tone = attentionTone(units);
  return h.div
    .key(project.id)
    .class(
      "flex flex-col transition-colors",
      tone === "danger"
        ? "bg-destructive/6 hover:bg-destructive/10"
        : tone === "warn"
          ? "bg-warning/5 hover:bg-warning/9"
          : "hover:bg-muted/35",
    )
    .attr("data-project-row", "")
    .children(
      h.div.class("relative flex min-h-13 items-center gap-3 px-4 py-2").children(
        ProjectTile(h, project, TILE_ICON),
        h.div.class("flex min-w-0 flex-1 items-center gap-2").children(
          Link(h, paths.project(project.id, "servers", orgId))
            .class(
              "min-w-0 truncate text-sm font-semibold tracking-heading outline-none after:absolute after:inset-y-1 after:right-12 after:left-2 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring",
            )
            .children(Highlight(h, project.name, needle)),
          pinned ? PinnedIcon(h) : null,
        ),
        h.div
          .class("relative z-10 hidden w-40 shrink-0 @xl:block @3xl:w-56")
          .children(
            read === "failed"
              ? null
              : read === "loading"
                ? Spinner(h, "mx-auto size-4")
                : units.length === 0
                  ? h.span.class("text-xs text-muted-foreground").children("No servers")
                  : HealthBar(h, options),
          ),
        h.div.class("w-16 shrink-0 text-right").children(
          ProjectCount(h, {
            key: `count-${shown.summary.project.id}`,
            props: { units, tone, phone: false },
          }),
        ),
        units.length === 0
          ? h.div
              .key("no-readings")
              .class(
                "hidden w-32 shrink-0 text-right font-mono text-xs text-muted-foreground @2xl:block",
              )
              .children("–")
          : ProjectReadings(h, { key: "readings", props: { units, look: "row" } }),
        ProjectActions(h, options, "tile"),
      ),
      read === "failed"
        ? h.div
            .key("problem")
            .class("px-4 pb-3")
            .children(ProjectFailure(h, summary, onRetry))
        : null,
    );
};

export const ProjectList = <M>(h: Html.H<M>, projects: ReadonlyArray<ProjectOptions<M>>) =>
  Card(h, "divide-y")
    .key("list")
    .children(
      h.div
        .key("heads")
        .class(
          "flex items-center gap-3 bg-card px-4 py-2 text-xs font-medium text-muted-foreground",
        )
        .children(
          h.span.class("min-w-0 flex-1").children("Project"),
          h.span.class("hidden w-40 shrink-0 @xl:block @3xl:w-56").children("Servers"),
          h.span.class("w-16 shrink-0 text-right").children("Up"),
          h.div
            .class("hidden w-32 shrink-0 grid-cols-2 gap-2 text-right @2xl:grid")
            .children(h.span("CPU"), h.span("RAM")),
          h.span.class("w-7 shrink-0").attr("aria-hidden", "true"),
        ),
      projects.map((options) => ProjectRow(h, options)),
    );
