import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import {
  draftOf,
  editOf,
  endpointProblem,
  headersProblem,
  problemsOf,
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
          headers: { mode: "replace", text: ` Authorization=Bearer ${SECRET} ` },
        },
        SETTINGS,
      ),
    ).toEqual({
      logLevel: "debug",
      nodeName: "eu-1",
      gatewayCpuMillis: 500,
      otlpHeaders: `Authorization=Bearer ${SECRET}`,
    });
    expect(editOf({ ...draft, headers: { mode: "remove" } }, SETTINGS)).toEqual({
      otlpHeaders: null,
    });
    const named = { ...SETTINGS, nodeName: "eu-1", otlpEndpoint: "http://127.0.0.1:4318" };
    expect(editOf({ ...draftOf(named), nodeName: "", otlpEndpoint: " " }, named)).toEqual({
      nodeName: null,
      otlpEndpoint: null,
    });
  });

  it("says why it cannot save, never quoting an endpoint or headers", () => {
    const draft = draftOf(SETTINGS);
    expect(problemsOf(draft)).toEqual({});
    const problems = problemsOf({
      ...draft,
      keepSystemBackups: "0",
      nodeName: "x".repeat(64),
      otlpEndpoint: `https://user:${SECRET}@otel.example`,
      headers: { mode: "replace", text: SECRET },
      gatewayCores: "0.05",
      gatewayMemoryMib: "64",
    });
    expect(problems).toEqual({
      keepSystemBackups: "Backups kept must be a whole number from 1 to 100000.",
      nodeName: "The name must be at most 63 characters.",
      otlpEndpoint: "Put credentials in the headers, not in the URL.",
      headers: "Pair 1 is not Key=Value.",
      gatewayCores: "CPU must be from 0.1 to 64 cores, in steps of 0.001.",
      gatewayMemoryMib: "Memory must be a whole number from 128 to 65536.",
    });
    expect(JSON.stringify(problems)).not.toContain(SECRET);
    expect(headersProblem("a=1,bad name=2")).toBe("Pair 2 has no valid header name.");
    expect(headersProblem(` , `)).toBe("Enter at least one Key=Value pair.");
    expect(headersProblem("A=1, B=x=y")).toBeUndefined();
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
});
