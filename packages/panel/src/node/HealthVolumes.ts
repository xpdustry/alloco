import { Backups, Catalog, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, type Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, ListVolumes } from "../api/sharedQueries.ts";
import { summaryOf } from "../backups/backupPolicyDraft.ts";
import { ListBackupPolicies, SetBackupPolicies } from "../backups/backupsApi.ts";
import {
  BackupChoice,
  backupSettingOf,
  SKIPPED_CHOICES,
  VolumePolicyPicker,
} from "../backups/VolumePolicyPicker.ts";
import { paths } from "../navigation/routes.ts";
import { ChoiceField } from "../operations/ChoiceField.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { Disclosure } from "../ui/Disclosure.ts";
import { plural } from "../ui/format.ts";
import { Link } from "../ui/Link.ts";
import { Awaited } from "../ui/Together.ts";

type Volume = Catalog.HealthVolume;

const SHOWN = 5;
const SERVERS_SHOWN = 2;

const LINK =
  "touch-target relative min-w-0 rounded underline decoration-muted-foreground/40 underline-offset-4 focus-ring hover:decoration-current";

const volumePath = ({ organisationId, projectId, servers: [server], action }: Volume) =>
  server === undefined
    ? paths.project(projectId, "volumes", organisationId)
    : paths.server(server.id, action === "check_backups" ? "backups" : "volumes", organisationId);

export const VolumeLinks = <M>(h: Html.H<M>, volume: Volume, note = volume.note) => {
  const { organisationId, servers, name, projectName } = volume;
  const more = servers.length - SERVERS_SHOWN;
  return h.div.class("flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground").children(
    Link(h, volumePath(volume))
      .class(
        LINK,
        "self-start font-mono text-sm font-medium wrap-anywhere text-foreground pointer-coarse:z-1 pointer-coarse:flex pointer-coarse:min-h-11 pointer-coarse:items-end",
      )
      .children(name),
    h.span.class("wrap-anywhere").children(
      servers.slice(0, SERVERS_SHOWN).map((server, index) =>
        h.span.key(server.id).children(
          index === 0 ? "on " : ", ",
          Link(h, paths.server(server.id, "overview", organisationId))
            .class(LINK)
            .children(server.name),
        ),
      ),
      `${more > 0 ? ` and ${more} more` : ""} in ${projectName}`,
    ),
    note === undefined ? null : h.span.class("wrap-anywhere").children(note),
  );
};

const VolumeChoice = Html.component({
  name: "HealthVolumeChoice",
  props: Schema.Struct({
    volume: Catalog.HealthVolume,
    policies: Schema.NullOr(Schema.Array(Backups.BackupPolicy)),
    failed: Schema.Boolean,
  }),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: {
    volumes: {
      query: ListVolumes,
      args: ({ props }) => ({ params: { projectId: props.volume.projectId } }),
    },
  },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { volume, policies, failed } = h.props;
    const listed = retainedQueryValue(h.queries.volumes)?.volumes;
    const current = listed?.find(({ id }) => id === volume.id);
    const policy = policies?.find(({ id }) => id === current?.backupPolicyId);
    const settled =
      (current?.backupsSkipped ?? null) !== null ||
      (policy !== undefined && Backups.schedules(policy.tiers));
    return h.div
      .class("flex flex-col gap-x-4 gap-y-2 py-2.5 @lg/group:flex-row @lg/group:items-center")
      .children(
        h.div
          .class("min-w-0 flex-1")
          .children(
            settled
              ? VolumeLinks(h, volume, "Saved. This list updates within a minute.")
              : VolumeLinks(h, volume),
          ),
        h.div.class("min-h-8 min-w-0 @lg/group:w-48 pointer-coarse:min-h-11").children(
          current === undefined
            ? null
            : VolumePolicyPicker(h, {
                key: "policy",
                props: { volume: current, policies, failed, allowed: true },
              }),
        ),
      );
  },
});

const Message = UiSchema.TaggedEnum({
  Toggled: { open: Schema.Boolean },
  PickedForAll: { choice: Schema.NullOr(BackupChoice) },
  ConfirmedAll: {},
  FinishedAll: {},
});
type Message = typeof Message.Type;

/** The picker reads the volume first, which takes a permission of its own. */
const NEEDED = ["volume.read", "volume.setBackupPolicy"] as const;

const checksOf = (volumes: ReadonlyArray<Volume>) =>
  volumes
    .filter(({ action }) => action === "choose_backup_policy")
    .flatMap(({ id }) => NEEDED.map((action) => ({ action, targets: { volume: id } })));

/** Matched by volume: while a new list is checked, the answers are still about the old one. */
const allowedOf = (rights: Query.Result<typeof CheckAccess>) => {
  const answers = retainedQueryValue(rights)?.answers ?? [];
  const granted = (id: string, action: string) =>
    answers.some(
      ({ check, decision }) =>
        check.targets["volume"] === id && check.action === action && decision.status === "allow",
    );
  return ({ id }: Volume) => NEEDED.every((action) => granted(id, action));
};

const isUndecided = ({ action, note }: Volume) =>
  action === "choose_backup_policy" && note === undefined;

export const HealthVolumes = Html.component({
  name: "HealthVolumes",
  props: Schema.Struct({
    organisationId: Ids.OrgId,
    heading: Schema.NullOr(Schema.String),
    volumes: Schema.Array(Catalog.HealthVolume),
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
    saving: Schema.Boolean,
    asked: Schema.NullOr(BackupChoice),
  }),
  message: Message,
  queries: {
    rights: {
      query: CheckAccess,
      args: ({ props }) => {
        const checks = checksOf(props.volumes);
        return checks.length === 0 ? undefined : { checks };
      },
    },
    policies: {
      query: ListBackupPolicies,
      args: ({ props, queries }) =>
        props.volumes.some(allowedOf(queries.rights))
          ? { params: { orgId: props.organisationId } }
          : undefined,
    },
  },
}).make({
  init: () => ({ open: false, saving: false, asked: null }),
  update: {
    Toggled: ($, { open }) => $.evolve({ open }),
    PickedForAll: ($, { choice }) => $.evolve({ asked: choice }),
    ConfirmedAll: ($) => {
      const { asked } = $.model;
      if (asked === null) return $.model;
      const volumeIds = $.props.volumes
        .filter(isUndecided)
        .filter(allowedOf($.queries.rights))
        .map(({ id }) => id);
      return $.evolve({ asked: null, saving: true }).run(
        SetBackupPolicies.make({ volumeIds, setting: backupSettingOf(asked) }).pipe(
          Command.map(() => Message.FinishedAll()),
        ),
      );
    },
    FinishedAll: ($) => $.evolve({ saving: false }),
  },
  view: (h, { open, saving, asked }) => {
    const { organisationId, heading, volumes } = h.props;
    const isAllowed = allowedOf(h.queries.rights);
    const allowed = volumes.filter(isAllowed);
    const together = allowed.filter(isUndecided);
    const policies = retainedQueryValue(h.queries.policies)?.policies ?? null;
    const scheduled = (policies ?? []).filter(({ tiers }) => Backups.schedules(tiers));
    const choices = [
      ...scheduled.map(({ id, name }) => ({ value: id, label: name })),
      ...SKIPPED_CHOICES,
    ];
    const list = (label: string, shown: ReadonlyArray<Volume>) =>
      h.ul
        .class("divide-y divide-border/60")
        .attr("aria-label", label)
        .children(
          shown.map((volume) =>
            h.li.key(volume.id).children(
              isAllowed(volume)
                ? VolumeChoice(h, {
                    key: volume.id,
                    props: { volume, policies, failed: AsyncResult.isFailure(h.queries.policies) },
                  })
                : h.div.class("py-2.5").children(VolumeLinks(h, volume)),
            ),
          ),
        );
    const rest = volumes.slice(SHOWN);
    const policy = scheduled.find(({ id }) => id === asked);
    return h.div.class("min-w-0").children(
      Awaited(h, checksOf(volumes).length > 0 && AsyncResult.isInitial(h.queries.rights)),
      heading === null && together.length < 2
        ? null
        : h.div
            .class(
              "flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border/60 pb-2.5 text-xs text-muted-foreground",
            )
            .children(
              h.span.class("mr-auto wrap-anywhere").children(heading ?? ""),
              together.length < 2
                ? null
                : ChoiceField<Message, BackupChoice | "">(h, {
                    key: "all",
                    label: `Backup policy for all ${together.length} volumes`,
                    look: "row",
                    className: "@lg/group:w-48",
                    disabled: saving || policies === null,
                    value: "",
                    choices: [{ value: "", label: `Set all ${together.length}…` }, ...choices],
                    onPick: (picked) =>
                      picked === ""
                        ? Message.Toggled({ open })
                        : Message.PickedForAll({ choice: picked }),
                  }),
            ),
      list(heading === null ? "Volumes" : `Volumes of ${heading}`, volumes.slice(0, SHOWN)),
      rest.length === 0
        ? null
        : h.div.class("-mx-4 border-t border-border/60").children(
            Disclosure(h, {
              key: "rest",
              open,
              onToggle: (next) => Message.Toggled({ open: next }),
              summary: [open ? "Show fewer" : `Show ${rest.length} more`],
              className: "px-4",
              children: [list("More volumes", rest)],
            }),
          ),
      ConfirmDialog(h, {
        key: "confirm",
        props: {
          open: asked !== null,
          title: `Set ${plural(together.length, "volume")} to “${choices.find(({ value }) => value === asked)?.label ?? ""}”?`,
          description:
            policy === undefined
              ? "Alloco will not back them up, and stops the warning."
              : `${summaryOf(policy.tiers)}.`,
          confirmLabel: `Set all ${together.length}`,
          harmless: true,
          pending: false,
          problem: null,
        },
        onEmit: {
          Confirmed: () => Message.ConfirmedAll(),
          Closed: () => Message.PickedForAll({ choice: null }),
        },
      }),
      allowed.length === 0
        ? null
        : Link(h, paths.feed(organisationId, "backups"))
            .class(LINK, "text-xs text-muted-foreground")
            .children(
              policies !== null && scheduled.length === 0
                ? "Create a backup policy with a schedule"
                : "Backup policies",
            ),
    );
  },
});
