import { Capabilities, type Catalog } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { InlineCallout } from "../../ui/Callout.ts";
import { ValueList } from "../../ui/ValueList.ts";
import { UnitCheckbox, UnitTextArea, UnitTextField } from "./unitFormFields.ts";
import { CAPABILITY_WORDS, type RunDraft, scratchProblems, userIn } from "./unitProcessDraft.ts";

export const ARGUMENTS_HINT = "One argument per line. Leave blank to use the image default.";
const OWNER = "10000:10000";
const WIDE = "sm:col-span-3";

const capabilitiesIn = (picked: ReadonlyArray<Catalog.UnitCapability>) =>
  Capabilities.UNIT_CAPABILITIES.filter((each) => picked.includes(each));

/** What a process runs with beside its image and command, for a grid of three columns. */
export const ProcessRunFields = <M>(
  h: Html.H<M>,
  options: {
    readonly draft: RunDraft;
    readonly problems: { readonly [Field in "user" | "workingDir" | "shmMiB"]: string | null };
    readonly disabled: boolean;
    readonly onEdit: (patch: Partial<RunDraft>) => M;
  },
) => {
  const { draft, problems, disabled, onEdit } = options;
  const idle = draft.capAdd.length > 0 && userIn(draft.user)?.uid !== 0;
  return [
    UnitTextArea(h, {
      key: "entrypoint",
      className: WIDE,
      label: "Entrypoint",
      hint: ARGUMENTS_HINT,
      value: draft.entrypoint,
      disabled,
      onUpdate: (entrypoint) => onEdit({ entrypoint }),
    }),
    UnitTextField(h, {
      key: "working-dir",
      className: "sm:col-span-2",
      label: "Working directory",
      mono: true,
      placeholder: "Image default",
      value: draft.workingDir,
      error: problems.workingDir,
      disabled,
      onUpdate: (workingDir) => onEdit({ workingDir }),
    }),
    UnitTextField(h, {
      key: "user",
      label: "Run as UID / GID",
      placeholder: "Auto (from image)",
      hint: `Leave blank to use the image's default user, or ${OWNER} if none is set or it defaults to root.`,
      value: draft.user,
      error: problems.user,
      disabled,
      onUpdate: (user) => onEdit({ user }),
    }),
    h.div
      .key("scratch")
      .class(WIDE)
      .children(
        ValueList(h, {
          key: "scratch",
          props: {
            label: "Writable scratch paths",
            noun: "scratch path",
            placeholder: "/var/cache/app",
            hint: "The root filesystem is read-only. /tmp, /run and /var/tmp are writable already.",
            values: draft.scratchPaths,
            problems: scratchProblems(draft.scratchPaths),
            disabled,
          },
          onEmit: { Changed: ({ values }) => onEdit({ scratchPaths: values }) },
        }),
      ),
    UnitTextField(h, {
      key: "shm",
      className: WIDE,
      width: "sm:max-w-48",
      label: "Shared memory (/dev/shm, MiB)",
      type: "number",
      min: 1,
      placeholder: "Default",
      hint: "Leave blank for a quarter of the memory limit, at least 64 MiB. It counts against the memory limit.",
      value: draft.shmMiB,
      error: problems.shmMiB,
      disabled,
      onUpdate: (shmMiB) => onEdit({ shmMiB }),
    }),
    h.fieldset
      .key("capabilities")
      .class("flex flex-col gap-2", WIDE)
      .children(
        h.legend.class("mb-1.5 text-xs text-muted-foreground").children("Added capabilities"),
        h.div.class("grid gap-x-4 gap-y-2 sm:grid-cols-2").children(
          Capabilities.UNIT_CAPABILITIES.map((capability) =>
            UnitCheckbox(h, {
              key: capability,
              label: capability,
              code: true,
              hint: CAPABILITY_WORDS[capability],
              checked: draft.capAdd.includes(capability),
              disabled,
              onToggle: (on) =>
                onEdit({
                  capAdd: capabilitiesIn(
                    on
                      ? [...draft.capAdd, capability]
                      : draft.capAdd.filter((each) => each !== capability),
                  ),
                }),
            }),
          ),
        ),
        h.p
          .class("text-xs text-muted-foreground")
          .children(
            `Only a process that starts as root holds them, so set Run as to 0: left blank, a root image runs as ${OWNER}. Images that start as root and drop to their own user, like nextcloud or linuxserver/*, need CHOWN, SETUID and SETGID.`,
          ),
        idle
          ? h.div.key("idle").children(
              InlineCallout(h, {
                tone: "warning",
                text: "Run as is not 0, so the capabilities ticked grant nothing.",
              }),
            )
          : null,
      ),
    h.div
      .key("console")
      .class(WIDE)
      .children(
        UnitCheckbox(h, {
          key: "console",
          label: "Attach interactive console (accepts commands from the panel)",
          checked: draft.console,
          disabled,
          onToggle: (console) => onEdit({ console }),
        }),
      ),
  ] as const;
};
