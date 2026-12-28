import { type Access, Bytes, System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { gateOf } from "../account/shared/accessGates.ts";
import { GetNodeSettings } from "../account/shared/accountOrgNodeApi.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { settingsForm, thenRefetched } from "../account/shared/settingsForm.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { RetryReads } from "../api/refetch.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { Badge } from "../ui/Badge.ts";
import { Button } from "../ui/Button.ts";
import { cores } from "../ui/format.ts";
import { SelectRow, TextRow, ValueRow, WideRow } from "../ui/FormRows.ts";
import { Icon } from "../ui/Icons.ts";
import { FocusFirstInput } from "../ui/keepsFocus.ts";
import { SliderRow } from "../ui/ResourceSlider.ts";
import { parseAmount } from "../ui/sliderStops.ts";
import { Awaited } from "../ui/Together.ts";
import { firstOf } from "../ui/valueRows.ts";
import { UpdateNodeSettings } from "./nodeCommands.ts";
import { NodeRestartRow } from "./NodeRestartRow.ts";
import {
  GATEWAY_CPU_STOPS,
  GATEWAY_MEMORY_STOPS,
  HeadersDraft,
  NodeSettingsDraft,
  nodeSettingsDraftOf,
  nodeSettingsProblems,
  nodeSettingsUpdateOf,
  stopsWithin,
} from "./nodeSettingsDraft.ts";
import { OtlpHeaderList } from "./OtlpHeaderList.ts";

type Settings = System.NodeSettings;

const LEVELS = [
  { value: "none", label: "None" },
  { value: "fatal", label: "Fatal" },
  { value: "error", label: "Error" },
  { value: "warn", label: "Warning" },
  { value: "info", label: "Info" },
  { value: "debug", label: "Debug" },
  { value: "trace", label: "Trace" },
] as const;

const WAITING = "Waiting for restart";

const HeaderRow = <M>(
  h: Html.H<M>,
  options: {
    readonly headers: HeadersDraft;
    readonly stored: boolean;
    readonly mark: string | undefined;
    readonly disabled: boolean;
    readonly onChange: (headers: HeadersDraft) => M;
  },
) => {
  const { headers, stored, mark, disabled, onChange } = options;
  if (headers._tag === "Replace") {
    const label = stored ? "New OTLP headers" : "OTLP headers";
    return WideRow(h, {
      key: "headers-edited",
      children: [
        h.div.class("flex items-start justify-between gap-3").children(
          h.div
            .class("flex min-w-0 flex-col gap-0.5")
            .children(
              h.span
                .class("flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm font-medium")
                .children(
                  label,
                  mark === undefined ? null : Badge(h, { variant: "warning" }).children(mark),
                ),
              h.p
                .class("text-xs text-pretty text-muted-foreground")
                .children("Stored encrypted and never shown again."),
            ),
          Button(h, {
            variant: "ghost",
            size: "sm",
            disabled,
            onPress: onChange(HeadersDraft.Keep()),
            children: [stored ? "Keep current" : "Cancel"],
          }),
        ),
        OtlpHeaderList(h, {
          key: "headers",
          props: { label, rows: headers.rows, disabled },
          onEmit: { Changed: ({ rows }) => onChange(HeadersDraft.Replace({ rows })) },
        }),
      ],
    }).onMount(FocusFirstInput());
  }
  const removing = headers._tag === "Remove";
  return ValueRow(h, {
    key: "headers",
    label: "OTLP headers",
    mark,
    description: removing
      ? "Removed when you save."
      : stored
        ? "Sent with every export. Write-only."
        : "Optional, such as a collector's API key.",
    children: [
      stored && !removing
        ? h.span
            .class("inline-flex items-center gap-1 text-sm")
            .children(Icon(h, "lock", "size-3"), "Headers stored")
        : h.span
            .class("text-sm text-muted-foreground")
            .children(removing ? "Headers will be removed" : "None"),
      Button(h, {
        size: "sm",
        disabled,
        reveals: true,
        onPress: onChange(HeadersDraft.Replace({ rows: [] })),
        children: [stored ? "Replace" : "Add headers"],
      }),
      stored
        ? Button(h, {
            variant: "ghost",
            size: "sm",
            disabled,
            onPress: onChange(removing ? HeadersDraft.Keep() : HeadersDraft.Remove()),
            children: removing ? ["Undo"] : [Icon(h, "trash"), "Remove"],
          })
        : null,
    ],
  });
};

const limitHint = <M>(
  h: Html.H<M>,
  options: {
    readonly waiting: boolean;
    readonly unknown: string;
    readonly host: string | null;
    readonly beyond: boolean;
  },
) => {
  const { waiting, unknown, host, beyond } = options;
  return [
    h.span
      .class("inline-flex flex-wrap items-center gap-1.5")
      .children(
        waiting ? Badge(h, { variant: "warning" }).children(WAITING) : null,
        host === null
          ? unknown
          : `This host has ${host}${beyond ? ", less than the gateway may use" : ""}.`,
      ),
  ];
};

const isBeyond = (typed: string, ceiling: number | null) =>
  ceiling !== null && (parseAmount(typed) ?? 0) > ceiling;

const hostOf = ({ host }: Settings) =>
  host === null
    ? { cores: null, memoryGiB: null, cpu: null, memory: null }
    : {
        cores: host.cpuMillis / 1000,
        memoryGiB: host.memoryMib / 1024,
        cpu: cores(host.cpuMillis / 1000),
        memory: Bytes.format(host.memoryMib * Bytes.MiB),
      };

const blockedBy = (draft: NodeSettingsDraft) =>
  firstOf(Struct.keys(nodeSettingsProblems(draft)).map((key) => nodeSettingsProblems(draft)[key]));

const NodeSettingsForm = settingsForm({
  name: "NodeSettingsForm",
  what: "Node settings",
  done: "Node settings saved",
  saved: System.NodeSettings,
  draft: NodeSettingsDraft,
  seed: nodeSettingsDraftOf,
  words: {
    nodeName: "the node name",
    logLevel: "the log level",
    keepSystemBackups: "the backups kept",
    otlpEndpoint: "the OTLP endpoint",
    headers: "the OTLP headers",
    gatewayCores: "the gateway's CPU",
    gatewayMemoryGiB: "the gateway's memory",
  },
  blockedBy,
  changes: (draft, base) =>
    blockedBy(draft) !== null || Struct.keys(nodeSettingsUpdateOf(draft, base)).length > 0,
  save: (base, draft) =>
    UpdateNodeSettings.make({
      payload: { ...nodeSettingsUpdateOf(draft, base), revision: base.revision },
    }).pipe(thenRefetched),
  rows: (h, { draft, live, disabled, edit }) => {
    const problems = nodeSettingsProblems(draft);
    const host = hostOf(live);
    const waits = (setting: Settings["pendingRestart"][number]) =>
      live.pendingRestart.includes(setting);
    return [
      TextRow(h, {
        key: "name",
        label: "Node name",
        description: `Leave empty to use the host's name, ${live.hostName}.`,
        placeholder: live.hostName,
        value: draft.nodeName,
        error: problems.nodeName,
        disabled,
        onUpdate: (nodeName) => edit({ nodeName }),
      }),
      SelectRow(h, {
        key: "level",
        label: "Log level",
        description: "The least severe line Alloco logs and exports.",
        value: draft.logLevel,
        options: LEVELS,
        disabled,
        onPick: (value) =>
          edit({
            logLevel: LEVELS.find((level) => level.value === value)?.value ?? draft.logLevel,
          }),
      }),
      TextRow(h, {
        key: "backups",
        label: "Database backups kept",
        description: "Scheduled backups of alloco.db. Manual ones stay until deleted.",
        value: draft.keepSystemBackups,
        inputMode: "numeric",
        error: problems.keepSystemBackups,
        disabled,
        onUpdate: (keepSystemBackups) => edit({ keepSystemBackups }),
      }),
      WideRow(h, {
        key: "restart-band",
        className: "gap-0.5 bg-muted/30",
        children: [
          h.h3.class("text-sm font-medium").children("Applies on restart"),
          h.p
            .class("text-xs text-pretty text-muted-foreground")
            .children(
              "What you save here waits for a restart of Alloco. New gateway limits recreate the gateway then, which drops traffic for a few seconds.",
            ),
        ],
      }),
      NodeRestartRow(h, { key: "restart", props: { settings: live } }),
      TextRow(h, {
        key: "endpoint",
        label: "OTLP endpoint",
        mark: waits("otlpEndpoint") ? WAITING : undefined,
        description:
          "Where Alloco exports traces, metrics and logs. Leave empty to export nothing.",
        value: draft.otlpEndpoint,
        type: "url",
        placeholder: "https://otel.example.com:4318",
        mono: true,
        error: problems.otlpEndpoint,
        disabled,
        onUpdate: (otlpEndpoint) => edit({ otlpEndpoint }),
      }),
      HeaderRow(h, {
        headers: draft.headers,
        stored: live.hasOtlpHeaders,
        mark: waits("otlpHeaders") ? WAITING : undefined,
        disabled,
        onChange: (headers) => edit({ headers }),
      }),
      SliderRow(h, {
        key: "gateway-cpu",
        label: "Gateway CPU",
        unit: "cores",
        stops: stopsWithin(GATEWAY_CPU_STOPS, host.cores),
        value: draft.gatewayCores,
        disabled,
        error: problems.gatewayCores,
        hint: limitHint(h, {
          waiting: waits("gatewayCpuMillis"),
          unknown: "How much CPU the gateway may use.",
          host: host.cpu,
          beyond: isBeyond(draft.gatewayCores, host.cores),
        }),
        onChange: (gatewayCores) => edit({ gatewayCores }),
      }),
      SliderRow(h, {
        key: "gateway-memory",
        label: "Gateway memory",
        unit: "GiB",
        stops: stopsWithin(GATEWAY_MEMORY_STOPS, host.memoryGiB),
        value: draft.gatewayMemoryGiB,
        disabled,
        error: problems.gatewayMemoryGiB,
        hint: limitHint(h, {
          waiting: waits("gatewayMemoryMib"),
          unknown: "How much memory the gateway may use.",
          host: host.memory,
          beyond: isBeyond(draft.gatewayMemoryGiB, host.memoryGiB),
        }),
        onChange: (gatewayMemoryGiB) => edit({ gatewayMemoryGiB }),
      }),
    ];
  },
});

const Message = UiSchema.TaggedEnum({ ClickedRetry: {} });

const EDIT: Access.Check = { action: "node.settings.update", targets: {} };

export const NodeSettingsSection = Html.component({
  name: "NodeSettingsSection",
  model: Schema.Struct({}),
  message: Message,
  queries: {
    gates: { query: CheckAccess, args: () => ({ checks: [EDIT] }) },
    settings: {
      query: GetNodeSettings,
      args: ({ queries }) => (gateOf(queries.gates, EDIT).allowed ? {} : undefined),
    },
  },
}).make({
  init: () => ({}),
  update: { ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)) },
  view: (h) =>
    h.div.class("contents").children(
      gateOf(h.queries.gates, EDIT).allowed
        ? TitledGroup(h, {
            id: h.id("settings"),
            icon: "sliders",
            title: "Node settings",
            description: "How Alloco itself runs on this node.",
            children: ReadState(h, {
              result: h.queries.settings,
              what: "the node settings",
              className: "p-4",
              onRetry: Message.ClickedRetry(),
              children: (settings) => [
                NodeSettingsForm(h, { key: "form", props: { saved: settings, locked: false } }),
              ],
            }),
          })
        : Awaited(h, gateOf(h.queries.gates, EDIT).state === "checking"),
    ),
});
