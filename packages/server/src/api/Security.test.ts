import { describe, expect, it } from "vitest";

import { requestLogLevel } from "./Security.ts";

describe("requestLogLevel", () => {
  it("keeps a probe's not-ready answer out of the error log", () => {
    expect(requestLogLevel("GET", "/v1/readyz", 503)).toBe("debug");
    expect(requestLogLevel("GET", "/v1/readyz", 200)).toBe("trace");
  });

  it("still logs a probe that breaks, and any other 5xx, as an error", () => {
    expect(requestLogLevel("GET", "/v1/healthz", 503)).toBe("error");
    expect(requestLogLevel("GET", "/v1/readyz", 500)).toBe("error");
    expect(requestLogLevel("GET", "/v1/units", 503)).toBe("error");
  });

  it("logs refusals as info and quiet reads as debug", () => {
    expect(requestLogLevel("POST", "/v1/units", 400)).toBe("info");
    expect(requestLogLevel("GET", "/v1/units", 200)).toBe("debug");
    expect(requestLogLevel("POST", "/v1/units", 201)).toBe("info");
  });
});
