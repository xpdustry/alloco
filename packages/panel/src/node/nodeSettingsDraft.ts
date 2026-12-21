/** Node › System › Node settings: the form's draft, what it saves, and why it cannot. */
import { NodeSettings } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { shownAmount } from "../ui/sliderStops.ts";
import {
  filled,
  firstOf,
  isBlankPair,
  type Pair,
  type PairProblem,
  splitLines,
} from "../ui/valueRows.ts";

type Settings = Schemas["NodeSettings"];
type Edit = Omit<Schemas["NodeSettingsUpdate"], "revision">;
export type Level = Schemas["NodeLogLevel"];

const BOUNDS = NodeSettings.NODE_SETTINGS_BOUNDS;

/** What happens to the stored OTLP headers: kept, replaced by `rows` once one is filled, or removed. */
export type Headers =
  | { readonly mode: "keep" }
  | { readonly mode: "replace"; readonly rows: ReadonlyArray<Pair> }
  | { readonly mode: "remove" };

export interface Draft {
  readonly logLevel: Level;
  readonly keepSystemBackups: string;
  /** Empty shows the host's name. */
  readonly nodeName: string;
  /** Empty exports nothing. */
  readonly otlpEndpoint: string;
  readonly headers: Headers;
  /** In cores, as server limits show CPU. */
  readonly gatewayCores: string;
  /** In GiB, as server limits show memory. */
  readonly gatewayMemoryGiB: string;
}

export const draftOf = (settings: Settings): Draft => ({
  logLevel: settings.logLevel,
  keepSystemBackups: String(settings.keepSystemBackups),
  nodeName: settings.nodeName ?? "",
  otlpEndpoint: settings.otlpEndpoint ?? "",
  headers: { mode: "keep" },
  // Six decimals keep every whole millicore and MiB: three would turn 192 MiB into 193.
  gatewayCores: shownAmount(settings.gatewayCpuMillis / 1000),
  gatewayMemoryGiB: shownAmount(settings.gatewayMemoryMib / 1024),
});

export type Problems = Partial<
  Record<
    | "keepSystemBackups"
    | "nodeName"
    | "otlpEndpoint"
    | "headers"
    | "gatewayCores"
    | "gatewayMemoryGiB",
    string
  >
>;

const wholeIn = (text: string, minimum: number, maximum: number, what: string) => {
  const value = Number(text.trim());
  if (text.trim() === "" || !Number.isInteger(value) || value < minimum || value > maximum) {
    return `${what} must be a whole number from ${minimum} to ${maximum}.`;
  }
  return undefined;
};

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
// oxlint-disable-next-line no-control-regex -- control characters are exactly what it refuses.
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/u;

/**
 * One pasted header, `Name=Value` or `Name: Value`. Without a name that could be one it is all value,
 * as is a token that only ends in the "=" of its encoding.
 */
const headerIn = (text: string): Pair => {
  const at = text.search(/[=:]/u);
  const name = text.slice(0, Math.max(at, 0)).trim();
  const value = text.slice(at + 1).trim();
  const padded = text[at] === "=" && /^=*$/u.test(value);
  return HEADER_NAME.test(name) && !padded ? { name, value } : { name: "", value: text };
};

/** The headers a pasted text holds, or `null` when it can only be a name. */
export const splitHeaders = (text: string): ReadonlyArray<Pair> | null => {
  // Commas stand between `Name=Value` pairs only: in a `Name: Value` line they are the value's.
  const parts = filled(splitLines(text)).flatMap((line) =>
    /^[^=]*:/u.test(line) ? [line] : filled(line.split(",")),
  );
  const [only = ""] = parts;
  return parts.length === 0 || (parts.length === 1 && HEADER_NAME.test(only))
    ? null
    : parts.map(headerIn);
};

/** The headers as the node takes them, `Key=Value` pairs between commas. Empty rows are ignored. */
const headersText = (rows: ReadonlyArray<Pair>) =>
  rows
    .filter((row) => !isBlankPair(row))
    .map((row) => `${row.name.trim()}=${row.value.trim()}`)
    .join(",");

const headerProblem = ({ name, value }: Pair): PairProblem | null => {
  if (name.trim() === "") return { field: "name", message: "Enter this header's name." };
  if (!HEADER_NAME.test(name.trim())) {
    return { field: "name", message: "This is not a valid header name." };
  }
  // The node reads a comma as the start of the next header.
  if (value.includes(",")) return { field: "value", message: "A value cannot hold a comma." };
  return CONTROL.test(value)
    ? { field: "value", message: "This value holds a control character." }
    : null;
};

/** Mirrors the server: why each header cannot be sent, never quoting it: it may be a secret. */
export const headerProblems = (rows: ReadonlyArray<Pair>): ReadonlyArray<PairProblem | null> => {
  const { maxLength } = BOUNDS.otlpHeaders;
  return rows.map((row, index) => {
    if (isBlankPair(row)) return null;
    if (headersText(rows.slice(0, index + 1)).length > maxLength) {
      return {
        field: "value",
        message: `Headers must be at most ${maxLength} characters in all.`,
      };
    }
    return headerProblem(row);
  });
};

/** Mirrors the server, never quoting the URL: it may hold a token. */
export const endpointProblem = (text: string): string | undefined => {
  if (text.length > BOUNDS.otlpEndpoint.maxLength) {
    return `The endpoint must be at most ${BOUNDS.otlpEndpoint.maxLength} characters.`;
  }
  if (!URL.canParse(text)) return "Enter a URL, such as https://otel.example.com:4318.";
  const url = new URL(text);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "The endpoint must start with http:// or https://.";
  }
  if (url.username !== "" || url.password !== "") {
    return "Put credentials in the headers, not in the URL.";
  }
  if (text.includes("?") || text.includes("#")) {
    return "Remove the query or fragment: put credentials in the headers.";
  }
  return undefined;
};

export const problemsOf = (draft: Draft): Problems => {
  const problems: Problems = {};
  const keep = wholeIn(
    draft.keepSystemBackups,
    BOUNDS.keepSystemBackups.minimum,
    BOUNDS.keepSystemBackups.maximum,
    "Backups kept",
  );
  if (keep !== undefined) problems.keepSystemBackups = keep;
  if (draft.nodeName.trim().length > BOUNDS.nodeName.maxLength) {
    problems.nodeName = `The name must be at most ${BOUNDS.nodeName.maxLength} characters.`;
  }
  const endpoint = draft.otlpEndpoint.trim();
  const url = endpoint === "" ? undefined : endpointProblem(endpoint);
  if (url !== undefined) problems.otlpEndpoint = url;
  if (draft.headers.mode === "replace") {
    const header = firstOf(headerProblems(draft.headers.rows));
    if (header !== null) problems.headers = header.message;
  }
  const cores = Number(draft.gatewayCores.trim());
  const { minimum, maximum } = BOUNDS.gatewayCpuMillis;
  if (
    draft.gatewayCores.trim() === "" ||
    !Number.isFinite(cores) ||
    cores * 1000 < minimum ||
    cores * 1000 > maximum ||
    !Number.isInteger(Math.round(cores * 1000 * 1000) / 1000)
  ) {
    problems.gatewayCores = `CPU must be from ${minimum / 1000} to ${maximum / 1000} cores, in steps of 0.001.`;
  }
  const gib = Number(draft.gatewayMemoryGiB.trim());
  const memory = BOUNDS.gatewayMemoryMib;
  if (
    draft.gatewayMemoryGiB.trim() === "" ||
    !Number.isFinite(gib) ||
    Math.round(gib * 1024) < memory.minimum ||
    Math.round(gib * 1024) > memory.maximum
  ) {
    problems.gatewayMemoryGiB = `Memory must be from ${memory.minimum / 1024} to ${memory.maximum / 1024} GiB.`;
  }
  return problems;
};

/** Only what the draft changes from `settings`, so a save never resends what it did not touch. */
export const editOf = (draft: Draft, settings: Settings): Edit => {
  const nodeName = draft.nodeName.trim() === "" ? null : draft.nodeName.trim();
  const otlpEndpoint = draft.otlpEndpoint.trim() === "" ? null : draft.otlpEndpoint.trim();
  const keep = Number(draft.keepSystemBackups);
  const cpu = Math.round(Number(draft.gatewayCores) * 1000);
  // Whole MiB, as the gateway's limit is kept.
  const memory = Math.round(Number(draft.gatewayMemoryGiB) * 1024);
  const otlpHeaders = draft.headers.mode === "replace" ? headersText(draft.headers.rows) : "";
  return {
    ...(draft.logLevel === settings.logLevel ? {} : { logLevel: draft.logLevel }),
    ...(keep === settings.keepSystemBackups ? {} : { keepSystemBackups: keep }),
    ...(nodeName === settings.nodeName ? {} : { nodeName }),
    ...(otlpEndpoint === settings.otlpEndpoint ? {} : { otlpEndpoint }),
    ...(otlpHeaders === "" ? {} : { otlpHeaders }),
    ...(draft.headers.mode === "remove" && settings.hasOtlpHeaders ? { otlpHeaders: null } : {}),
    ...(cpu === settings.gatewayCpuMillis ? {} : { gatewayCpuMillis: cpu }),
    ...(memory === settings.gatewayMemoryMib ? {} : { gatewayMemoryMib: memory }),
  };
};

export const SETTING_LABELS: Readonly<Record<Schemas["NodeRestartSetting"], string>> = {
  otlpEndpoint: "OTLP endpoint",
  otlpHeaders: "OTLP headers",
  gatewayCpuMillis: "gateway CPU",
  gatewayMemoryMib: "gateway memory",
};

/** The gateway's slider stops: server limits' stops, from the gateway's own floor. */
export const GATEWAY_CPU_STOPS: ReadonlyArray<number> = [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64];
export const GATEWAY_MEMORY_STOPS: ReadonlyArray<number> = [
  0.125, 0.25, 0.5, 1, 2, 4, 8, 16, 32, 64,
];

/**
 * The stops a host with `ceiling` offers, ending on it: no more than it has. All of them on a host
 * not known. A saved amount above it stays as saved, at the track's end.
 */
export const stopsWithin = (stops: ReadonlyArray<number>, ceiling: number | null) => {
  const max = stops.at(-1);
  if (ceiling === null || max === undefined || ceiling >= max) return stops;
  return [...stops.filter((stop) => stop < ceiling), ceiling];
};

/** Restarting with these recreates the gateway, which drops traffic for a few seconds. */
export const recreatesGateway = (pending: ReadonlyArray<Schemas["NodeRestartSetting"]>) =>
  pending.includes("gatewayCpuMillis") || pending.includes("gatewayMemoryMib");

/** `a`, `a and b`, `a, b and c`. */
export const listed = (names: ReadonlyArray<string>) =>
  names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
