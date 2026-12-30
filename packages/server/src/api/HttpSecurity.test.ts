import { describe, expect, it } from "vitest";

import { requestLogLevel } from "./HttpSecurity.ts";

describe("requestLogLevel", () => {
  it("keeps a probe's not-ready answer out of the error log", () => {
    expect(requestLogLevel("GET", "/api/ready", 503)).toBe("debug");
    expect(requestLogLevel("GET", "/api/ready", 200)).toBe("trace");
  });

  it("still logs a probe that breaks, and any other 5xx, as an error", () => {
    expect(requestLogLevel("GET", "/api/live", 503)).toBe("error");
    expect(requestLogLevel("GET", "/api/ready", 500)).toBe("error");
    expect(requestLogLevel("GET", "/api/units", 503)).toBe("error");
  });

  it("logs refusals as info and quiet reads as debug", () => {
    expect(requestLogLevel("POST", "/api/units", 400)).toBe("info");
    expect(requestLogLevel("GET", "/api/units", 200)).toBe("debug");
    expect(requestLogLevel("POST", "/api/units", 201)).toBe("info");
  });
});
