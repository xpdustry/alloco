import { assert, describe, it } from "@effect/vitest";

import { CONSOLE_PATH, EVENTS_PATH, MCP_PATH, PANEL, routeOf, UNMATCHED } from "./RouteNames.ts";

describe("RouteNames", () => {
  it("names a request by its route's template, never its ids", () => {
    assert.strictEqual(
      routeOf("GET", "/v1/units/unt_0000000000ejhs95bcykyhb4nb"),
      "/v1/units/:unitId",
    );
    assert.strictEqual(
      routeOf("DELETE", "/v1/system/backups/sbk_0000000000ewbssg3vjv086hhm"),
      "/v1/system/backups/:backupId",
    );
    assert.strictEqual(routeOf("HEAD", "/v1/system/status"), "/v1/system/status");
  });

  it("prefers a literal segment over a parameter", () => {
    assert.strictEqual(routeOf("GET", "/v1/me/sessions"), "/v1/me/sessions");
  });

  it("names the streams and the MCP endpoint served beside the API", () => {
    assert.strictEqual(routeOf("GET", "/v1/events"), EVENTS_PATH);
    assert.strictEqual(routeOf("GET", "/v1/units/unt_1/console"), CONSOLE_PATH);
    assert.strictEqual(routeOf("POST", "/v1/mcp"), MCP_PATH);
    assert.strictEqual(routeOf("DELETE", "/v1/mcp"), MCP_PATH);
  });

  it("folds every unknown path into one name", () => {
    assert.strictEqual(routeOf("GET", "/v1/nope/unt_1/secret"), UNMATCHED);
    assert.strictEqual(routeOf("PATCH", "/v1/system/status"), UNMATCHED);
    assert.strictEqual(routeOf("GET", "/assets/index-abc123.js"), PANEL);
    assert.strictEqual(routeOf("GET", "/v1x"), PANEL);
  });
});
