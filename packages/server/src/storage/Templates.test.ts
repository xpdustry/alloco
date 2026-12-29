import { assert, describe, it } from "@effect/vitest";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

import * as Templates from "./Templates.ts";

const context: Templates.TemplateContext = {
  server: new Map<string, Templates.TemplateValue>([
    ["MOTD", { kind: "value", value: "server wins" }],
    ["RCON_PASSWORD", { kind: "secret", value: Redacted.make("hunter2") }],
  ]),
  project: new Map<string, Templates.TemplateValue>([
    ["MOTD", { kind: "value", value: "project loses" }],
    ["REGION", { kind: "value", value: "eu-west" }],
    ["ALLOCO_SERVER", { kind: "value", value: "overridden" }],
  ]),
  builtins: {
    organisation: "acme",
    project: "games",
    server: "lobby",
    domain: null,
    ports: [{ name: "game", containerPort: 25_565, protocol: "tcp", hostPort: 25_565 }],
  },
};

const tooLarge = (bytes: number, maxBytes = Templates.MAX_MANAGED_FILE_BYTES) =>
  `This managed file is ${bytes} bytes. The limit is ${maxBytes} UTF-8 bytes.`;

type Refusal = Result.Result.Failure<ReturnType<typeof Templates.renderForHost>>;

/** What a template renders to, or why it does not. */
const shown = (
  result: Result.Result<{ readonly content: string | Redacted.Redacted }, Refusal>,
) => {
  if (Result.isSuccess(result)) {
    const { content } = result.success;
    return typeof content === "string" ? content : Redacted.value(content);
  }
  const error = result.failure;
  return error._tag === "TemplateError" ? `${error.reason}:${error.variable}` : error.detail;
};
const render = (template: string, given: Partial<Templates.TemplateContext> = {}, max?: number) =>
  shown(Templates.renderForHost(template, { ...context, ...given }, max));
const values = (named: Readonly<Record<string, string>>) => ({
  server: new Map<string, Templates.TemplateValue>(
    Object.entries(named).map(([key, value]) => [key, { kind: "value", value }]),
  ),
});
const withDomain = (hostname: string, kind: "direct" | "http") => ({
  builtins: { ...context.builtins, domain: { hostname, kind } },
});

describe("storage/Templates", () => {
  it.each<[string, string, Partial<Templates.TemplateContext>]>([
    ["{{MOTD}} {{ REGION }} {{ALLOCO_SERVER}}", "server wins eu-west overridden", {}],
    ["{{ALLOCO_PROJECT}} {{ALLOCO_ORG}} {{ALLOCO_PORT_GAME}}", "games acme 25565", {}],
    ["{{ALLOCO_DOMAIN}}", "play.example.org", withDomain("play.example.org", "direct")],
    ["{{ALLOCO_URL}}", "missing_builtin:ALLOCO_URL", withDomain("play.example.org", "direct")],
    ["{{ALLOCO_DOMAIN}}", "*.example.com", withDomain("*.example.com", "http")],
    ["{{ALLOCO_DOMAIN}}", "missing_builtin:ALLOCO_DOMAIN", {}],
    ["{{ALLOCO_URL}}", "missing_builtin:ALLOCO_URL", {}],
    ["{{ALLOCO_PORT_RCON}}", "unknown:ALLOCO_PORT_RCON", {}],
    ["{{NOPE}}", "unknown:NOPE", {}],
    ["[{{UNSET}}] {{MOTD}}", "[] server wins", { optional: new Set(["UNSET", "MOTD"]) }],
    ["{{UNSTE}}", "unknown:UNSTE", { optional: new Set(["UNSET"]) }],
    ["{{ MOTD | upper }}", "syntax:MOTD | upper", {}],
    ["{{a.b}}", "syntax:a.b", {}],
    ["tail {{MOTD", "syntax:", {}],
    ["\\{{MOTD}} and }} and {", "{{MOTD}} and }} and {", {}],
    [
      String.raw`C:\games\server \\{{MOTD}} \\\{{RCON_PASSWORD}} \{{`,
      String.raw`C:\games\server \server wins \{{RCON_PASSWORD}} {{`,
      {},
    ],
  ])("renders %j as %j", (template, expected, given) => {
    assert.strictEqual(render(template, given), expected);
  });

  it("says that a wildcard primary domain has no single URL", () => {
    const wildcard = { ...context, ...withDomain("*.example.com", "http") };
    const refused = Result.getOrThrow(
      Result.flip(Templates.renderForHost("{{ALLOCO_URL}}", wildcard)),
    );
    assert.strictEqual(
      refused.message,
      "ALLOCO_URL has no value. The primary domain *.example.com is a wildcard, so it has no single URL.",
    );
  });

  it("marks a render as secret only if it holds a secret", () => {
    const isSecret = (template: string) =>
      Result.getOrThrow(Templates.renderForHost(template, context)).containsSecret;
    assert.strictEqual(render("p={{RCON_PASSWORD}}"), "p=hunter2");
    assert.isTrue(isSecret("p={{RCON_PASSWORD}}"));
    assert.isFalse(isSecret("{{MOTD}} \\{{RCON_PASSWORD}}"));
  });

  it("masks every secret of a preview before rendering, so none is checked or counted", () => {
    const masked = `server wins: ${Templates.SECRET_MASK}`;
    const bytes = Buffer.byteLength(masked);
    for (const secret of ["", "hunter2", "two\nlines", "nul\0", "x".repeat(1000)]) {
      const value: Templates.TemplateValue = { kind: "secret", value: Redacted.make(secret) };
      const server = new Map([...context.server, ["RCON_PASSWORD", value] as const]);
      const preview = (max: number) =>
        Templates.preview("{{MOTD}}: {{RCON_PASSWORD}}", { ...context, server }, max);
      assert.deepStrictEqual(
        preview(bytes),
        Result.succeed({ content: masked, containsSecret: true }),
      );
      assert.strictEqual(shown(preview(bytes - 1)), tooLarge(bytes, bytes - 1));
    }
  });

  it("stops a render as soon as it passes the byte cap, counting UTF-8", () => {
    const big = values({ BIG: "x".repeat(1024 * 1024), WIDE: "é😀" });
    assert.strictEqual(render("{{BIG}}".repeat(5), big), tooLarge(5 * 1024 * 1024));
    assert.lengthOf(render("{{BIG}}".repeat(4), big), 4 * 1024 * 1024);
    assert.strictEqual(render("{{WIDE}}", big, 5), tooLarge(6, 5));
    assert.strictEqual(render("{{WIDE}}", big, 6), "é😀");
  });

  it("refuses a value that would write lines of its own, unless its name has the line alone", () => {
    const key = "-----BEGIN-----\nabc\n-----END-----";
    const injected = values({ LF: "hi\nonline-mode=false", CR: "a\rb", NUL: "a\0b", KEY: key });
    assert.strictEqual(render("online-mode=true\nmotd={{LF}}\n", injected), "value:LF");
    assert.strictEqual(render("motd={{CR}}", injected), "value:CR");
    assert.strictEqual(render("{{NUL}}", injected), "value:NUL");
    assert.strictEqual(render("{{KEY}} trailing", injected), "value:KEY");
    assert.strictEqual(render("# key\r\n{{KEY}}\r\nend\n", injected), `# key\r\n${key}\r\nend\n`);
  });

  it("lists the names a template fills, once each", () => {
    assert.deepStrictEqual(
      Templates.namesOf("{{A}}{{B}}{{ A }}\\{{C}}"),
      Result.succeed(["A", "B"]),
    );
  });

  it("redacts a whole file whose values break its lines or its size", () => {
    const redact = (template: string, value: string) =>
      Templates.redact(template, [{ key: "X", value: { kind: "value", value } }]);
    assert.strictEqual(redact("motd={{X}}", "hi"), "motd=hi");
    assert.strictEqual(redact("motd={{X}}", "hi\ninjected=1"), Templates.REDACTED_FALLBACK);
    assert.strictEqual(
      redact("{{X}}".repeat(5), "x".repeat(1024 * 1024)),
      Templates.REDACTED_FALLBACK,
    );
  });
});
