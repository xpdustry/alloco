import { NodeSettings } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { BLANK_PAIR, pastedPairs } from "../ui/valueRows.ts";
import {
  draftOf,
  editOf,
  endpointProblem,
  GATEWAY_CPU_STOPS,
  GATEWAY_MEMORY_STOPS,
  headerProblems,
  problemsOf,
  splitHeaders,
  stopsWithin,
} from "./nodeSettingsDraft.ts";

const SECRET = "s3cr3t-collector-token";

const SETTINGS: Schemas["NodeSettings"] = {
  logLevel: "info",
  keepSystemBackups: 7,
  nodeName: null,
  hostName: "host-1",
  otlpEndpoint: null,
  hasOtlpHeaders: true,
  gatewayCpuMillis: 2000,
  gatewayMemoryMib: 1024,
  pendingRestart: [],
  restart: { supported: true, unsupportedReason: null },
  host: { cpuMillis: 8000, memoryMib: 16_384 },
  revision: 3,
};

describe("node settings draft", () => {
  it("sends only what changed, the stored headers kept unless replaced or removed", () => {
    const draft = draftOf(SETTINGS);
    expect(editOf(draft, SETTINGS)).toEqual({});
    expect(
      editOf(
        {
          ...draft,
          logLevel: "debug",
          nodeName: "  eu-1 ",
          gatewayCores: "0.5",
          gatewayMemoryGiB: "1.5",
          headers: {
            mode: "replace",
            rows: [
              { name: " Authorization ", value: ` Bearer ${SECRET} ` },
              { name: "", value: " " },
              { name: "X-Scope", value: "a=b" },
            ],
          },
        },
        SETTINGS,
      ),
    ).toEqual({
      logLevel: "debug",
      nodeName: "eu-1",
      gatewayCpuMillis: 500,
      gatewayMemoryMib: 1536,
      otlpHeaders: `Authorization=Bearer ${SECRET},X-Scope=a=b`,
    });
    // Rows opened and left empty keep what is stored.
    expect(
      editOf({ ...draft, headers: { mode: "replace", rows: [{ name: "", value: "" }] } }, SETTINGS),
    ).toEqual({});
    expect(editOf({ ...draft, headers: { mode: "remove" } }, SETTINGS)).toEqual({
      otlpHeaders: null,
    });
    const named = { ...SETTINGS, nodeName: "eu-1", otlpEndpoint: "http://127.0.0.1:4318" };
    expect(editOf({ ...draftOf(named), nodeName: "", otlpEndpoint: " " }, named)).toEqual({
      nodeName: null,
      otlpEndpoint: null,
    });
  });

  it("shows the gateway's memory in GiB and keeps it in whole MiB", () => {
    const draft = draftOf({ ...SETTINGS, gatewayMemoryMib: 1536 });
    expect(draft.gatewayMemoryGiB).toBe("1.5");
    expect(editOf({ ...draft, gatewayMemoryGiB: "0.3" }, SETTINGS)).toEqual({
      gatewayMemoryMib: 307,
    });
    expect(problemsOf({ ...draft, gatewayMemoryGiB: "64" })).toEqual({});
    expect(problemsOf({ ...draft, gatewayMemoryGiB: "65" }).gatewayMemoryGiB).toBe(
      "Memory must be from 0.125 to 64 GiB.",
    );
  });

  it("keeps every whole MiB and millicore the gateway takes through a save of something else", () => {
    const { gatewayMemoryMib, gatewayCpuMillis } = NodeSettings.NODE_SETTINGS_BOUNDS;
    const drifted: Array<number> = [];
    for (let mib = gatewayMemoryMib.minimum; mib <= gatewayMemoryMib.maximum; mib++) {
      const settings = { ...SETTINGS, gatewayMemoryMib: mib };
      const draft = draftOf(settings);
      const edit = editOf({ ...draft, nodeName: "eu-1" }, settings);
      if (problemsOf(draft).gatewayMemoryGiB !== undefined || "gatewayMemoryMib" in edit) {
        drifted.push(mib);
      }
    }
    expect(drifted).toEqual([]);
    expect(gatewayMemoryMib.maximum - gatewayMemoryMib.minimum + 1).toBe(65_409);
    expect(draftOf({ ...SETTINGS, gatewayMemoryMib: 192 }).gatewayMemoryGiB).toBe("0.1875");
    for (let millis = gatewayCpuMillis.minimum; millis <= gatewayCpuMillis.maximum; millis++) {
      const settings = { ...SETTINGS, gatewayCpuMillis: millis };
      const draft = draftOf(settings);
      const edit = editOf({ ...draft, nodeName: "eu-1" }, settings);
      if (problemsOf(draft).gatewayCores !== undefined || "gatewayCpuMillis" in edit) {
        drifted.push(millis);
      }
    }
    expect(drifted).toEqual([]);
  });

  it("offers the gateway no more than the host has, ending on what it has", () => {
    // A 1-core, 512 MiB host.
    expect(stopsWithin(GATEWAY_CPU_STOPS, 1)).toEqual([0.25, 0.5, 1]);
    expect(stopsWithin(GATEWAY_MEMORY_STOPS, 0.5)).toEqual([0.125, 0.25, 0.5]);
    expect(stopsWithin(GATEWAY_CPU_STOPS, 3)).toEqual([0.25, 0.5, 1, 2, 3]);
    expect(stopsWithin(GATEWAY_MEMORY_STOPS, null)).toEqual(GATEWAY_MEMORY_STOPS);
  });

  it("says why it cannot save, never quoting an endpoint or headers", () => {
    const draft = draftOf(SETTINGS);
    expect(problemsOf(draft)).toEqual({});
    const problems = problemsOf({
      ...draft,
      keepSystemBackups: "0",
      nodeName: "x".repeat(64),
      otlpEndpoint: `https://user:${SECRET}@otel.example`,
      headers: { mode: "replace", rows: [{ name: "", value: SECRET }] },
      gatewayCores: "0.05",
      gatewayMemoryGiB: "0.0625",
    });
    expect(problems).toEqual({
      keepSystemBackups: "Backups kept must be a whole number from 1 to 100000.",
      nodeName: "The name must be at most 63 characters.",
      otlpEndpoint: "Put credentials in the headers, not in the URL.",
      headers: "Enter this header's name.",
      gatewayCores: "CPU must be from 0.1 to 64 cores, in steps of 0.001.",
      gatewayMemoryGiB: "Memory must be from 0.125 to 64 GiB.",
    });
    expect(JSON.stringify(problems)).not.toContain(SECRET);
    const rows = [
      { name: "A", value: "1" },
      { name: "", value: "" },
      { name: "bad name", value: SECRET },
      { name: "B", value: `x=y,${SECRET}` },
      { name: "C", value: "x".repeat(8192) },
    ];
    expect(headerProblems(rows)).toEqual([
      null,
      null,
      { field: "name", message: "This is not a valid header name." },
      { field: "value", message: "A value cannot hold a comma." },
      { field: "value", message: "Headers must be at most 8192 characters in all." },
    ]);
    expect(endpointProblem("ftp://otel.example")).toBe(
      "The endpoint must start with http:// or https://.",
    );
    expect(endpointProblem(`https://otel.example/?token=${SECRET}`)).toBe(
      "Remove the query or fragment: put credentials in the headers.",
    );
    expect(endpointProblem("https://otel.example/#x")).toBe(
      "Remove the query or fragment: put credentials in the headers.",
    );
    expect(endpointProblem("https://otel.example/otlp")).toBeUndefined();
    expect(endpointProblem("otel.example")).toBe(
      "Enter a URL, such as https://otel.example.com:4318.",
    );
  });

  it("never offers slider endpoints past the gateway maximum on large hosts", () => {
    const cores = stopsWithin(GATEWAY_CPU_STOPS, 96);
    const memory = stopsWithin(GATEWAY_MEMORY_STOPS, 128);
    expect(cores).toEqual(GATEWAY_CPU_STOPS);
    expect(memory).toEqual(GATEWAY_MEMORY_STOPS);
    expect(
      problemsOf({
        ...draftOf(SETTINGS),
        gatewayCores: String(cores.at(-1)),
        gatewayMemoryGiB: String(memory.at(-1)),
      }),
    ).toEqual({});
  });

  it("reads both spellings of a pasted header", () => {
    expect(splitHeaders("Authorization: Basic YQ==\r\nX-Org=1, X-Scope=a=b\n")).toEqual([
      { name: "Authorization", value: "Basic YQ==" },
      { name: "X-Org", value: "1" },
      { name: "X-Scope", value: "a=b" },
    ]);
    // A comma belongs to the value of a `Name: Value` line, never to the name of a next one.
    expect(splitHeaders(`Authorization: x,${SECRET}=1`)).toEqual([
      { name: "Authorization", value: `x,${SECRET}=1` },
    ]);
    expect(splitHeaders("X-Org")).toBeNull();
  });

  it("ends a name at a separator, and takes one before any name for a typo", () => {
    const typed = (before: string, text: string, value = "") =>
      pastedPairs({ name: before, value }, { before, text, after: "" }, splitHeaders, "=:");
    expect(typed("Authorization", "=", "old")).toEqual([{ name: "Authorization", value: "old" }]);
    expect(typed("bad name", ": x")).toEqual([{ name: "bad name", value: "x" }]);
    expect(typed("Authorization", ": x\nX-Org: 7")).toEqual([
      { name: "Authorization", value: "x" },
      { name: "X-Org", value: "7" },
    ]);
    expect(typed("", "=")).toBeNull();
    expect(typed("Auth", "o")).toBeNull();
  });

  it("never puts what may be a secret in a header's name, nor drops it", () => {
    const named = { name: "Authorization", value: "" };
    const kept = { name: "Authorization", value: "old" };
    const at = (before: string, text: string) => ({ before, text, after: "" });
    const into = (row: typeof named, before: string, text: string) =>
      pastedPairs(row, at(before, text), splitHeaders, "=:");
    const token = `Bearer ${SECRET}`;
    expect(into(BLANK_PAIR, "", `Authorization=${token}\n${SECRET}`)).toEqual([
      { name: "Authorization", value: token },
      { name: "", value: SECRET },
    ]);
    expect(into(BLANK_PAIR, "", token)).toEqual([{ name: "", value: token }]);
    expect(into(BLANK_PAIR, "", `${SECRET}==`)).toEqual([{ name: "", value: `${SECRET}==` }]);
    expect(into(BLANK_PAIR, "", `-H "Authorization: ${token}"`)).toEqual([
      { name: "", value: `-H "Authorization: ${token}"` },
    ]);
    expect(into(named, "Authorization", token)).toEqual([{ name: "Authorization", value: token }]);
    expect(into(named, "Authorization", `: ${token}`)).toEqual([
      { name: "Authorization", value: token },
    ]);
    expect(into(kept, "Authorization", token)).toEqual([kept, { name: "", value: token }]);
    // Wherever the caret was in it, the name stays as it is.
    for (const [before, after] of [
      ["", "Authorization"],
      ["Auth", "orization"],
    ] as const) {
      const text = `${SECRET}==`;
      expect(pastedPairs(named, { before, text, after }, splitHeaders, "=:")).toEqual([
        { name: "Authorization", value: text },
      ]);
    }
    expect(into(named, "Authorization", "X-Org: 7")).toEqual([
      named,
      { name: "X-Org", value: "7" },
    ]);
  });
});
