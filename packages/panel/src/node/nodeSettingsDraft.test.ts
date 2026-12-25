import { NodeSettings } from "@alloco/contract";
import { describe, expect, it } from "@effect/vitest";

import { insertedIn, pastedPairs } from "../ui/valueRows.ts";
import {
  endpointProblem,
  GATEWAY_CPU_STOPS,
  headerProblems,
  HeadersDraft,
  nodeSettingsDraftOf,
  nodeSettingsProblems,
  nodeSettingsUpdateOf,
  splitHeaders,
  stopsWithin,
} from "./nodeSettingsDraft.ts";
import { testNodeSettings } from "./TestNodeSettings.ts";

const SECRET = "s3cr3t-collector-token";
const settings = testNodeSettings();
const draft = nodeSettingsDraftOf(settings);

describe("node settings", () => {
  it("sends only what changed", () => {
    expect(nodeSettingsUpdateOf(draft, settings)).toEqual({});
    expect(
      nodeSettingsUpdateOf(
        {
          ...draft,
          nodeName: "  eu-1 ",
          gatewayMemoryGiB: "1.5",
          headers: HeadersDraft.Replace({
            rows: [
              { name: " Authorization ", value: ` Bearer ${SECRET} ` },
              { name: "", value: " " },
              { name: "X-Scope", value: "a=b" },
            ],
          }),
        },
        settings,
      ),
    ).toEqual({
      nodeName: "eu-1",
      gatewayMemoryMib: 1536,
      otlpHeaders: `Authorization=Bearer ${SECRET},X-Scope=a=b`,
    });
  });

  it("keeps the stored headers until they are replaced or removed", () => {
    const emptied = HeadersDraft.Replace({ rows: [{ name: "", value: "" }] });
    expect(nodeSettingsUpdateOf({ ...draft, headers: emptied }, settings)).toEqual({});
    expect(nodeSettingsUpdateOf({ ...draft, headers: HeadersDraft.Remove() }, settings)).toEqual({
      otlpHeaders: null,
    });
  });

  it("never changes a gateway limit that was not edited", () => {
    const { gatewayMemoryMib, gatewayCpuMillis } = NodeSettings.NODE_SETTINGS_BOUNDS;
    const drifted: Array<object> = [];
    const check = (saved: typeof settings) => {
      const update = nodeSettingsUpdateOf(nodeSettingsDraftOf(saved), saved);
      if (Object.keys(update).length > 0) drifted.push(update);
    };
    for (let mib = gatewayMemoryMib.minimum; mib <= gatewayMemoryMib.maximum; mib++)
      check(testNodeSettings({ gatewayMemoryMib: mib }));
    for (let millis = gatewayCpuMillis.minimum; millis <= gatewayCpuMillis.maximum; millis++)
      check(testNodeSettings({ gatewayCpuMillis: millis }));
    expect(drifted).toEqual([]);
  });

  it("offers the gateway up to what the host has", () => {
    expect(stopsWithin(GATEWAY_CPU_STOPS, 3)).toEqual([0.25, 0.5, 1, 2, 3]);
    expect(stopsWithin(GATEWAY_CPU_STOPS, 96)).toEqual(GATEWAY_CPU_STOPS);
    expect(stopsWithin(GATEWAY_CPU_STOPS, null)).toEqual(GATEWAY_CPU_STOPS);
  });

  it("never quotes an endpoint or a header in a problem", () => {
    const problems = Object.values(
      nodeSettingsProblems({
        ...draft,
        otlpEndpoint: `https://user:${SECRET}@otel.example`,
        headers: HeadersDraft.Replace({ rows: [{ name: "", value: SECRET }] }),
      }),
    );
    expect(problems).toContain("Put credentials in the headers, not in the URL.");
    expect(problems).toContain("Enter this header's name.");
    expect(problems.join(" ")).not.toContain(SECRET);
    expect(endpointProblem("ftp://otel.example")).toContain("http:// or https://");
    expect(endpointProblem("https://otel.example/otlp")).toBeNull();
    expect(headerProblems([{ name: "A", value: `x,${SECRET}` }])).toEqual([
      { field: "value", message: "A value cannot contain a comma." },
    ]);
  });
});

describe("pasted headers", () => {
  const paste = (row: { name: string; value: string }, next: string) =>
    pastedPairs(row, insertedIn(row.name, next), splitHeaders, "=:");

  it("reads both spellings, and keeps a comma in the value of a line with a colon", () => {
    expect(splitHeaders("Authorization: Basic YQ==\r\nX-Org=1, X-Scope=a=b\n")).toEqual([
      { name: "Authorization", value: "Basic YQ==" },
      { name: "X-Org", value: "1" },
      { name: "X-Scope", value: "a=b" },
    ]);
    expect(splitHeaders("Authorization: x,y=1")).toEqual([
      { name: "Authorization", value: "x,y=1" },
    ]);
    expect(splitHeaders("X-Org")).toBeNull();
  });

  it("moves a secret pasted into the name to the value", () => {
    const blank = { name: "", value: "" };
    expect(paste(blank, `Authorization=Bearer ${SECRET}`)).toEqual([
      { name: "Authorization", value: `Bearer ${SECRET}` },
    ]);
    expect(paste({ name: "Authorization", value: "" }, `Authorization: Bearer ${SECRET}`)).toEqual([
      { name: "Authorization", value: `Bearer ${SECRET}` },
    ]);
    expect(paste(blank, "Authorization")).toBeNull();
  });
});
