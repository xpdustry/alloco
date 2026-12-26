import { type Ids, Permissions } from "@alloco/contract";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import type { Html } from "effect/ui/html";
import { Input } from "effect/ui/kit";

import type { Gate } from "../account/shared/accessGates.ts";
import { PasswordField } from "../account/shared/PasswordField.ts";
import type { RecipeFacts } from "../recipes/recipeFacts.ts";
import { Button } from "../ui/Button.ts";
import { Callout } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { Dialog } from "../ui/Dialog.ts";
import { FoldPanel } from "../ui/Fold.ts";
import { LabelledCheckbox, Pills } from "../ui/FormRows.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Hint } from "../ui/Hint.ts";
import { Icon } from "../ui/Icons.ts";
import { INPUT } from "../ui/TextField.ts";
import type { PickGroup } from "../unit-sections/serverPicks.ts";
import { ServerTree } from "../unit-sections/ServerTree.ts";
import { UnitTextField } from "../unit-sections/unitFormFields.ts";
import {
  addPort,
  addVariable,
  type ServerDraft,
  type VariableDraft,
  variableProblems,
} from "./createServerDraft.ts";
import type { EditServerDraft } from "./serverBasicsStep.ts";
import {
  allowedPortsLabel,
  draftClaims,
  effectiveExposure,
  Exposure,
  EXPOSURE_LABELS,
  nextFreePort,
  type PortDraft,
  portOf,
  portProblems,
  type PortRoom,
  ProtocolChoice,
  protocolsOf,
  publishPorts,
} from "./serverPortDraft.ts";
import { addRowRef, removeRowRef } from "./serverRows.ts";
import { StepHeading, StepList } from "./serverStepSection.ts";

const PROTOCOLS = [
  { value: "tcp", label: "TCP" },
  { value: "udp", label: "UDP" },
  { value: "both", label: "Both" },
];

const SECRETS = Permissions.permissionOf("secrets.manage").label;
const ASK_ADMIN = "An organisation admin can add a public port range under Organisation, Budget.";
const MAX_PORT = 65_535;
const QUIET = "text-xs text-muted-foreground";

const isExposure = Schema.is(Exposure);
const isProtocol = Schema.is(ProtocolChoice);

const listed = (words: ReadonlyArray<string>) =>
  words.length < 2 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

export interface PortAccess<M> {
  readonly room: PortRoom;
  readonly addRange: Gate;
  readonly onAddRange: M;
}

const AddRangeButton = <M>(h: Html.H<M>, key: string, { addRange, onAddRange }: PortAccess<M>) =>
  GatedButton(h, {
    key,
    props: { label: "Add port range", icon: "plus", size: "sm", gate: addRange, opensDialog: true },
    onEmit: { Pressed: () => onAddRange },
  });

/** Says why a port that the recipe publishes stays private, which keeps players out. */
export const PortReach = <M>(
  h: Html.H<M>,
  options: {
    readonly draft: ServerDraft;
    readonly facts: RecipeFacts | null;
    readonly ports: PortAccess<M>;
    readonly onEdit: EditServerDraft<M>;
  },
) => {
  const { draft, facts, ports } = options;
  const { room } = ports;
  if (draft.source !== "recipe" || facts === null) return null;
  const isShut = (port: PortDraft) =>
    effectiveExposure(port) === "private" &&
    protocolsOf(port.protocol).every((protocol) =>
      facts.ports.some(
        (declared) =>
          declared.containerPort === Number(port.container) &&
          declared.protocol === protocol &&
          declared.exposure === "public",
      ),
    );
  const shut = draft.ports.filter(isShut);
  if (shut.length === 0) return null;
  const opened = publishPorts(
    draft.ports.map((port) => (isShut(port) ? { ...port, exposure: "public", host: "" } : port)),
    room,
  );
  const free = opened.some(({ exposure }, index) => exposure !== draft.ports[index]?.exposure);
  const one = shut.length === 1;
  const which = `${one ? "Port" : "Ports"} ${listed(shut.map(({ container }) => container))}`;
  const advice = ports.addRange.allowed ? [] : [ASK_ADMIN];
  const reason =
    room.ranges.length === 0
      ? [`${which} ${one ? "stays" : "stay"} private: no public ports here yet.`, ...advice]
      : free
        ? [`${which} ${one ? "is" : "are"} private to this project.`]
        : [`${which} ${one ? "stays" : "stay"} private: every public port is taken.`, ...advice];
  return h.div.key("reach").children(
    Callout(h, {
      tone: "warning",
      title:
        facts.kind === "game"
          ? "Players cannot join from the internet"
          : "External clients cannot connect",
      children: reason.map((line) => h.p.key(line).children(line)),
      actions: [
        free
          ? Button(h, {
              size: "sm",
              onPress: options.onEdit({ ports: opened }),
              children: [Icon(h, "globe"), "Make public"],
            })
          : AddRangeButton(h, "reach-range", ports),
      ],
    }),
  );
};

export const ServerNetworkStep = <M>(
  h: Html.H<M>,
  options: {
    readonly draft: ServerDraft;
    readonly facts: RecipeFacts | null;
    readonly ports: PortAccess<M>;
    readonly disabled: boolean;
    readonly maySetSecrets: boolean;
    readonly waitFor: {
      readonly open: boolean;
      readonly groups: ReadonlyArray<PickGroup>;
      readonly loading: boolean;
      readonly failed: boolean;
      readonly onToggle: (open: boolean) => M;
    };
    readonly onEdit: EditServerDraft<M>;
    readonly onRemove: (list: "ports" | "variables", id: number) => M;
    readonly onGenerate: (id: number) => M;
  },
) => {
  const { draft, facts, ports, disabled, waitFor, onEdit } = options;
  const { room } = ports;
  const portErrors = portProblems(draft.ports, room);
  const variableErrors = variableProblems(draft.variables);

  const changePort = (id: number, fields: Partial<PortDraft>) =>
    onEdit({ ports: draft.ports.map((port) => (port.id === id ? { ...port, ...fields } : port)) });

  const PublicPort = (port: PortDraft, error: string | null) => {
    if (room.ranges.length === 0) {
      return h.div
        .key("no-ranges")
        .class(
          "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed px-3 py-2",
        )
        .children(
          h.p.class(QUIET).children("This organisation has no public port ranges yet."),
          AddRangeButton(h, `range-${port.id}`, ports),
        );
    }
    const others = draft.ports.filter(({ id }) => id !== port.id);
    const free = nextFreePort(
      { ranges: room.ranges, claims: [...room.claims, ...draftClaims(others)] },
      port.protocol,
    );
    return UnitTextField(h, {
      key: `host-${port.id}`,
      label: "Public port",
      type: "number",
      min: 1,
      max: MAX_PORT,
      mono: true,
      width: "w-28",
      placeholder: free === null ? "" : `${free}`,
      hint: `Allowed: ${allowedPortsLabel(room.ranges)}`,
      value: port.host,
      error: Str.isEmpty(port.host) ? null : error,
      disabled,
      beside: [
        Button(h, {
          size: "sm",
          disabled: disabled || free === null || `${free}` === port.host,
          onPress: changePort(port.id, { host: free === null ? port.host : `${free}` }),
          children: [free === null ? "No free ports" : "Pick free port"],
        }),
      ],
      onUpdate: (host) => changePort(port.id, { host }),
    });
  };

  const PortRow = (port: PortDraft, index: number) => {
    const problem = portErrors[index] ?? null;
    const exposure = effectiveExposure(port);
    const wrong =
      problem?.field === "container" && Str.isNonEmpty(port.container) ? problem.message : null;
    const labelled = (label: string, className: string) =>
      h.div
        .key(label)
        .class("flex min-w-0 flex-col gap-1.5", className)
        .children(h.span.class(QUIET).attr("aria-hidden", "true").children(label));
    return h.li
      .key(`port-${port.id}`)
      .class("min-w-0 py-3 first:pt-0 last:pb-0")
      .children(
        h.div.class("flex min-w-0 flex-col gap-2").children(
          h.div
            .class(
              "flex flex-wrap items-end gap-x-2 gap-y-3 @max-sm/form:grid @max-sm/form:grid-cols-new-port @xl/form:gap-x-4 @max-[19rem]/form:[&_button]:px-1 @[19rem]/form:@max-xl/form:[&_button]:px-1.5",
            )
            .children(
              UnitTextField(h, {
                key: `container-${port.id}`,
                label: "Container port",
                quiet: true,
                type: "number",
                min: 1,
                max: MAX_PORT,
                mono: true,
                width: "w-24 @max-xl/form:w-20",
                placeholder: "8080",
                value: port.container,
                disabled,
                decorate: (input) =>
                  input.attr("aria-invalid", wrong === null ? undefined : "true"),
                onUpdate: (container) => changePort(port.id, { container }),
              }),
              labelled("Protocol", "").children(
                Pills(h, {
                  key: `protocol-${port.id}`,
                  label: "Protocol",
                  value: port.protocol,
                  items: PROTOCOLS,
                  disabled,
                  onPick: (value) =>
                    changePort(port.id, isProtocol(value) ? { protocol: value } : {}),
                }),
              ),
              labelled("Exposure", "@max-sm/form:col-span-full @max-sm/form:row-start-2").children(
                Pills(h, {
                  key: `exposure-${port.id}`,
                  label: "Exposure",
                  reveals: true,
                  value: exposure,
                  items: Exposure.literals.map((value) => ({
                    value,
                    label: EXPOSURE_LABELS[value],
                    disabled: value === "http" && port.protocol === "udp",
                  })),
                  disabled,
                  onPick: (value) =>
                    changePort(port.id, isExposure(value) ? { exposure: value } : {}),
                }),
              ),
              Button(h, {
                variant: "ghost",
                size: "icon-sm",
                className:
                  "ml-auto text-muted-foreground @max-sm/form:col-start-3 @max-sm/form:row-start-1",
                label:
                  portOf(port.container) === null ? "Remove port" : `Remove port ${port.container}`,
                disabled,
                onPress: options.onRemove("ports", port.id),
                children: [Icon(h, "trash")],
              }).ref(removeRowRef("ports", port.id)),
            ),
          wrong === null
            ? null
            : h.p
                .key("wrong")
                .class("text-xs text-destructive")
                .attr("role", "alert")
                .children(wrong),
        ),
        FoldPanel(h, {
          key: "public",
          open: exposure === "public",
          children: [
            h.div
              .class("pt-2")
              .children(PublicPort(port, problem?.field === "host" ? problem.message : null)),
          ],
        }),
      );
  };

  const changeVariable = (id: number, fields: Partial<VariableDraft>) =>
    onEdit({
      variables: draft.variables.map((row) => (row.id === id ? { ...row, ...fields } : row)),
    });

  const PlainInput = (
    attrs: Readonly<Record<string, string | undefined>>,
    className: string,
    value: string,
    onUpdate: (value: string) => M,
  ) =>
    Input(h, {
      element: h.input.class(cn(INPUT, "font-mono", className)).attrs({
        "data-slot": "input",
        autocomplete: "off",
        autocapitalize: "none",
        autocorrect: "off",
        spellcheck: "false",
        ...attrs,
      }),
      props: { disabled: disabled, value },
      onUpdate: (event) => onUpdate(event.value),
    });

  const VariableRow = (row: VariableDraft, index: number) => {
    const key = row.key.trim();
    const name = Str.isEmpty(key) ? "variable" : key;
    const value = Redacted.value(row.value);
    const setValue = (typed: string) => changeVariable(row.id, { value: Redacted.make(typed) });
    const wrong = (variableErrors[index] ?? null) !== null && Str.isNonEmpty(row.key);
    return h.li
      .key(`variable-${row.id}`)
      .class(
        "grid min-w-0 grid-cols-label-value items-center gap-x-3 gap-y-1 @max-xl/form:py-2 @max-xl/form:first:pt-0 @max-xl/form:last:pb-0 @max-xs/form:gap-x-1 @xl/form:flex @xl/form:gap-2 @max-xs/form:[&_input]:px-1.5",
      )
      .children(
        PlainInput(
          { "aria-label": "Name", placeholder: "NAME", "aria-invalid": wrong ? "true" : undefined },
          "min-w-0 @xl/form:w-52 @xl/form:flex-none",
          row.key,
          (typed) => changeVariable(row.id, { key: typed }),
        ),
        h.div
          .key("value")
          .class("col-start-1 row-start-2 min-w-0 @xl/form:flex-1")
          .attr("data-instant", "The same field, hidden or not.")
          .children(
            row.secret
              ? PasswordField(h, {
                  key: `secret-value-${row.id}`,
                  props: {
                    label: `Value of ${name}`,
                    unlabelled: true,
                    subject: name,
                    copyable: true,
                    autocomplete: "off",
                    value,
                    disabled,
                  },
                  onEmit: { Updated: ({ value: typed }) => setValue(typed) },
                })
              : PlainInput(
                  { "aria-label": `Value of ${name}`, placeholder: "value" },
                  "",
                  value,
                  setValue,
                ),
          ),
        LabelledCheckbox(h, {
          key: `secret-${row.id}`,
          className:
            "col-start-2 row-start-1 items-center justify-self-center pointer-coarse:min-h-11",
          label: "Secret",
          checked: row.secret,
          disabled: disabled || (!row.secret && !options.maySetSecrets),
          onToggle: (secret) => changeVariable(row.id, { secret }),
        }),
        h.div
          .key("actions")
          .class("flex w-20 shrink-0 items-center justify-end gap-1 pointer-coarse:gap-0")
          .children(
            row.secret
              ? GatedButton(h, {
                  key: `generate-${row.id}`,
                  props: {
                    label: `Generate a value for ${name}`,
                    tip: "Generate a random value",
                    icon: "refresh",
                    compact: true,
                    quiet: true,
                    variant: "ghost",
                    size: "icon-sm",
                    gate: { state: "allowed", allowed: true, reason: null, missing: [] },
                    disabled,
                  },
                  onEmit: { Pressed: () => options.onGenerate(row.id) },
                })
              : null,
            Button(h, {
              variant: "ghost",
              size: "icon-sm",
              className: "text-muted-foreground",
              label: `Remove variable ${key}`.trimEnd(),
              disabled,
              onPress: options.onRemove("variables", row.id),
              children: [Icon(h, "trash")],
            }).ref(removeRowRef("variables", row.id)),
          ),
      );
  };

  const nameOf = (id: Ids.UnitId) => {
    for (const group of waitFor.groups) {
      const server = group.servers.find((each) => each.id === id);
      if (server === undefined) continue;
      const place = group.project?.name ?? server.from;
      return place === null ? server.name : `${place} / ${server.name}`;
    }
    return id;
  };

  const declared = facts?.ports.map(
    ({ containerPort, protocol }) => `${containerPort}/${protocol}`,
  );

  return h.div.class("flex flex-col divide-y *:py-4 *:first:pt-0 *:last:pb-0").children(
    h.section
      .key("ports")
      .class("flex flex-col gap-3")
      .children(
        StepHeading(h, "Ports", [
          Button(h, {
            size: "sm",
            disabled,
            reveals: true,
            onPress: onEdit({ ports: addPort(draft.ports) }),
            children: [Icon(h, "plus"), "Add port"],
          }).ref(addRowRef("ports")),
        ]),
        draft.ports.length === 0 &&
          draft.source === "recipe" &&
          declared !== undefined &&
          declared.length > 0
          ? h.p
              .key("declared")
              .class(QUIET)
              .children(
                `The recipe declares ${declared.join(", ")}. No public port will be assigned.`,
              )
          : null,
        PortReach(h, { draft, facts, ports, onEdit }),
        StepList(h, { label: "Ports", children: draft.ports.map(PortRow) }),
      ),
    h.section
      .key("variables")
      .class("flex flex-col gap-3")
      .children(
        StepHeading(h, "Environment variables", [
          Button(h, {
            size: "sm",
            disabled,
            reveals: true,
            onPress: onEdit({ variables: addVariable(draft.variables) }),
            children: [Icon(h, "plus"), "Add variable"],
          }).ref(addRowRef("variables")),
        ]),
        h.p
          .class("-mt-2", QUIET)
          .children(
            `These values override project variables.${options.maySetSecrets ? "" : ` Secret variables take “${SECRETS}”, which you don't have here.`}`,
          ),
        StepList(h, {
          label: "Environment variables",
          className: "flex flex-col @max-xl/form:divide-y @xl/form:gap-2",
          children: draft.variables.map(VariableRow),
        }),
      ),
    h.section
      .key("wait-for")
      .class("flex flex-col gap-2")
      .children(
        h.div.class("flex flex-wrap items-center gap-2").children(
          h.h3.class("mr-auto text-sm font-medium").children("Wait for"),
          draft.startsAfter.map((id) =>
            Button(h, {
              size: "sm",
              className: "max-w-full min-w-0",
              label: `Remove ${nameOf(id)}`,
              disabled,
              onPress: onEdit({ startsAfter: draft.startsAfter.filter((each) => each !== id) }),
              children: [h.span.class("truncate").children(nameOf(id)), Icon(h, "close")],
            }).key(id),
          ),
          Hint(h, {
            key: "choose-servers",
            props: {
              text: "Choose servers to start first",
              label: "Choose servers to wait for",
              look: "touch-target relative inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-background focus-ring hover:bg-muted dark:border-input dark:bg-input/30 dark:hover:bg-input/50 pointer-coarse:size-9",
              attrs: { "aria-haspopup": "dialog" },
            },
            onEmit: { Pressed: () => waitFor.onToggle(true) },
            slots: { content: [Icon(h, "plus")] },
          }),
        ),
        Dialog(h, {
          key: "wait-for",
          open: waitFor.open,
          title: "Wait for",
          description:
            "Start once these servers are ready. If a readiness check times out, startup continues.",
          onClose: waitFor.onToggle(false),
          body: () => [
            ServerTree(h, {
              key: "servers",
              props: {
                label: "Wait for",
                groups: waitFor.groups,
                selected: draft.startsAfter,
                loading: waitFor.loading,
                failed: waitFor.failed,
              },
              onEmit: { Changed: ({ selected }) => onEdit({ startsAfter: selected }) },
            }),
          ],
          footer: () => [
            Button(h, {
              variant: "default",
              onPress: waitFor.onToggle(false),
              children: ["Done"],
            }),
          ],
        }),
      ),
  );
};
