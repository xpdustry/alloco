import { NodeSettings, System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { UiSchema } from "effect/ui";

import { parseAmount, shownAmount } from "../ui/sliderStops.ts";
import {
  filled,
  firstOf,
  isBlankPair,
  type Pair,
  type PairProblem,
  splitLines,
} from "../ui/valueRows.ts";

type Settings = System.NodeSettings;

const BOUNDS = NodeSettings.NODE_SETTINGS_BOUNDS;

export const HeadersDraft = UiSchema.TaggedEnum({
  Keep: {},
  Replace: {
    rows: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
  },
  Remove: {},
});
export type HeadersDraft = typeof HeadersDraft.Type;

export const NodeSettingsDraft = Schema.Struct({
  logLevel: System.NodeLogLevel,
  keepSystemBackups: Schema.String,
  nodeName: Schema.String,
  otlpEndpoint: Schema.String,
  headers: HeadersDraft,
  gatewayCores: Schema.String,
  gatewayMemoryGiB: Schema.String,
});
export type NodeSettingsDraft = typeof NodeSettingsDraft.Type;

export const nodeSettingsDraftOf = (settings: Settings): NodeSettingsDraft => ({
  logLevel: settings.logLevel,
  keepSystemBackups: `${settings.keepSystemBackups}`,
  nodeName: settings.nodeName ?? "",
  otlpEndpoint: settings.otlpEndpoint ?? "",
  headers: HeadersDraft.Keep(),
  gatewayCores: shownAmount(settings.gatewayCpuMillis / 1000),
  gatewayMemoryGiB: shownAmount(settings.gatewayMemoryMib / 1024),
});

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
// oxlint-disable-next-line no-control-regex -- control characters are what a header value cannot have.
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/u;

/** A token can end in the "=" of its encoding, so text without a valid name before the mark is all value. */
const headerIn = (text: string): Pair => {
  const at = text.search(/[=:]/u);
  const name = text.slice(0, Math.max(at, 0)).trim();
  const value = text.slice(at + 1).trim();
  const padded = text[at] === "=" && /^=*$/u.test(value);
  return HEADER_NAME.test(name) && !padded ? { name, value } : { name: "", value: text };
};

export const splitHeaders = (text: string): ReadonlyArray<Pair> | null => {
  const parts = filled(splitLines(text)).flatMap((line) =>
    /^[^=]*:/u.test(line) ? [line] : filled(line.split(",")),
  );
  const [only = ""] = parts;
  return parts.length === 0 || (parts.length === 1 && HEADER_NAME.test(only))
    ? null
    : parts.map(headerIn);
};

const headersText = (rows: ReadonlyArray<Pair>) =>
  rows
    .filter((row) => !isBlankPair(row))
    .map((row) => `${row.name.trim()}=${row.value.trim()}`)
    .join(",");

const headerProblem = ({ name, value }: Pair): PairProblem | null => {
  if (Str.isEmpty(name.trim())) return { field: "name", message: "Enter this header's name." };
  if (!HEADER_NAME.test(name.trim()))
    return { field: "name", message: "This is not a valid header name." };
  if (value.includes(",")) return { field: "value", message: "A value cannot contain a comma." };
  return CONTROL.test(value)
    ? { field: "value", message: "This value contains a control character." }
    : null;
};

export const headerProblems = (rows: ReadonlyArray<Pair>): ReadonlyArray<PairProblem | null> => {
  const { maxLength } = BOUNDS.otlpHeaders;
  return rows.map((row, index) => {
    if (isBlankPair(row)) return null;
    return headersText(rows.slice(0, index + 1)).length > maxLength
      ? { field: "value", message: `Headers must be at most ${maxLength} characters in all.` }
      : headerProblem(row);
  });
};

export const endpointProblem = (text: string): string | null => {
  const { maxLength } = BOUNDS.otlpEndpoint;
  if (text.length > maxLength) return `The endpoint must be at most ${maxLength} characters.`;
  if (!URL.canParse(text)) return "Enter a URL, such as https://otel.example.com:4318.";
  const url = new URL(text);
  if (url.protocol !== "http:" && url.protocol !== "https:")
    return "The endpoint must start with http:// or https://.";
  if (Str.isNonEmpty(url.username) || Str.isNonEmpty(url.password))
    return "Put credentials in the headers, not in the URL.";
  return text.includes("?") || text.includes("#")
    ? "Remove the query or fragment: put credentials in the headers."
    : null;
};

const backupsProblem = (text: string) => {
  const { minimum, maximum } = BOUNDS.keepSystemBackups;
  const count = parseAmount(text);
  return count === null || !Number.isInteger(count) || count < minimum || count > maximum
    ? `Backups kept must be a whole number from ${minimum} to ${maximum}.`
    : null;
};

const cpuProblem = (text: string) => {
  const { minimum, maximum } = BOUNDS.gatewayCpuMillis;
  const millis = Math.round((parseAmount(text) ?? Number.NaN) * 1_000_000) / 1000;
  return Number.isInteger(millis) && millis >= minimum && millis <= maximum
    ? null
    : `CPU must be from ${minimum / 1000} to ${maximum / 1000} cores, in steps of 0.001.`;
};

const memoryProblem = (text: string) => {
  const { minimum, maximum } = BOUNDS.gatewayMemoryMib;
  const mebibytes = Math.round((parseAmount(text) ?? Number.NaN) * 1024);
  return mebibytes >= minimum && mebibytes <= maximum
    ? null
    : `Memory must be from ${minimum / 1024} to ${maximum / 1024} GiB.`;
};

export const nodeSettingsProblems = (draft: NodeSettingsDraft) => {
  const { maxLength } = BOUNDS.nodeName;
  const endpoint = draft.otlpEndpoint.trim();
  return {
    nodeName:
      draft.nodeName.trim().length > maxLength
        ? `The name must be at most ${maxLength} characters.`
        : null,
    keepSystemBackups: backupsProblem(draft.keepSystemBackups),
    otlpEndpoint: Str.isEmpty(endpoint) ? null : endpointProblem(endpoint),
    headers:
      draft.headers._tag === "Replace"
        ? (firstOf(headerProblems(draft.headers.rows))?.message ?? null)
        : null,
    gatewayCores: cpuProblem(draft.gatewayCores),
    gatewayMemoryGiB: memoryProblem(draft.gatewayMemoryGiB),
  };
};

const textOrNull = (text: string) => (Str.isEmpty(text.trim()) ? null : text.trim());

export const nodeSettingsUpdateOf = (
  draft: NodeSettingsDraft,
  settings: Settings,
): Omit<System.NodeSettingsUpdate, "revision"> => {
  const nodeName = textOrNull(draft.nodeName);
  const otlpEndpoint = textOrNull(draft.otlpEndpoint);
  const keepSystemBackups = Number(draft.keepSystemBackups);
  const gatewayCpuMillis = Math.round(Number(draft.gatewayCores) * 1000);
  const gatewayMemoryMib = Math.round(Number(draft.gatewayMemoryGiB) * 1024);
  const otlpHeaders = draft.headers._tag === "Replace" ? headersText(draft.headers.rows) : "";
  return {
    ...(draft.logLevel === settings.logLevel ? {} : { logLevel: draft.logLevel }),
    ...(keepSystemBackups === settings.keepSystemBackups ? {} : { keepSystemBackups }),
    ...(nodeName === settings.nodeName ? {} : { nodeName }),
    ...(otlpEndpoint === settings.otlpEndpoint ? {} : { otlpEndpoint }),
    ...(Str.isEmpty(otlpHeaders) ? {} : { otlpHeaders }),
    ...(draft.headers._tag === "Remove" && settings.hasOtlpHeaders ? { otlpHeaders: null } : {}),
    ...(gatewayCpuMillis === settings.gatewayCpuMillis ? {} : { gatewayCpuMillis }),
    ...(gatewayMemoryMib === settings.gatewayMemoryMib ? {} : { gatewayMemoryMib }),
  };
};

type RestartSetting = Settings["pendingRestart"][number];

export const RESTART_LABELS: Readonly<Record<RestartSetting, string>> = {
  otlpEndpoint: "OTLP endpoint",
  otlpHeaders: "OTLP headers",
  gatewayCpuMillis: "gateway CPU",
  gatewayMemoryMib: "gateway memory",
};

export const GATEWAY_CPU_STOPS = [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64];
export const GATEWAY_MEMORY_STOPS = [0.125, 0.25, 0.5, 1, 2, 4, 8, 16, 32, 64];

export const stopsWithin = (stops: ReadonlyArray<number>, ceiling: number | null) => {
  const top = stops.at(-1);
  return ceiling === null || top === undefined || ceiling >= top
    ? stops
    : [...stops.filter((stop) => stop < ceiling), ceiling];
};

export const recreatesGateway = (pending: ReadonlyArray<RestartSetting>) =>
  pending.includes("gatewayCpuMillis") || pending.includes("gatewayMemoryMib");

export const listed = (names: ReadonlyArray<string>) =>
  names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
