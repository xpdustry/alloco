import { assert, describe, it } from "@effect/vitest";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Str from "effect/String";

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

const failure = <A>(
  result: Result.Result<
    A,
    | { readonly _tag: "TemplateError"; readonly reason: string; readonly variable: string }
    | { readonly _tag: "Invalid"; readonly detail: string }
  >,
) => {
  if (Result.isSuccess(result)) return "rendered";
  const error = result.failure;
  return error._tag === "TemplateError" ? `${error.reason}:${error.variable}` : error.detail;
};

describe("storage/Templates", () => {
  it("fills names by precedence: server, project, then built-ins", () => {
    const rendered = Templates.renderForHost(
      "motd={{MOTD}} region={{ REGION }} name={{ALLOCO_SERVER}} in={{ALLOCO_PROJECT}} org={{ALLOCO_ORG}} port={{ALLOCO_PORT_GAME}}",
      context,
    );
    assert.isTrue(Result.isSuccess(rendered));
    if (Result.isFailure(rendered)) return;
    assert.strictEqual(
      Redacted.value(rendered.success.content),
      "motd=server wins region=eu-west name=overridden in=games org=acme port=25565",
    );
    assert.isFalse(rendered.success.containsSecret);
  });

  it("fills a direct hostname without inventing an HTTPS URL", () => {
    const direct: Templates.TemplateContext = {
      ...context,
      builtins: { ...context.builtins, domain: { hostname: "play.example.org", kind: "direct" } },
    };
    const domain = Result.getOrThrow(Templates.renderForHost("{{ALLOCO_DOMAIN}}", direct));
    assert.strictEqual(Redacted.value(domain.content), "play.example.org");
    assert.strictEqual(
      failure(Templates.renderForHost("{{ALLOCO_URL}}", direct)),
      "missing_builtin:ALLOCO_URL",
    );
  });

  it("has no single URL under a wildcard primary domain, and says so", () => {
    const wildcard = {
      ...context,
      builtins: {
        ...context.builtins,
        domain: { hostname: "*.example.com", kind: "http" as const },
      },
    };
    const domain = Result.getOrThrow(Templates.renderForHost("{{ALLOCO_DOMAIN}}", wildcard));
    assert.strictEqual(Redacted.value(domain.content), "*.example.com");
    const url = Result.flip(Templates.renderForHost("{{ALLOCO_URL}}", wildcard));
    assert.strictEqual(
      Result.getOrThrow(url).message,
      "ALLOCO_URL has no value. The primary domain *.example.com is a wildcard, so it has no single URL.",
    );
  });

  it("writes \\{{ as a literal {{ and leaves lone braces alone", () => {
    const rendered = Templates.renderForHost("\\{{MOTD}} and }} and {", context);
    assert.strictEqual(
      Redacted.value(Result.getOrThrow(rendered).content),
      "{{MOTD}} and }} and {",
    );
    assert.isFalse(Result.getOrThrow(rendered).containsSecret);
  });

  it("only consumes backslashes immediately before an opener", () => {
    const rendered = Templates.renderForHost(
      String.raw`C:\games\server \\{{MOTD}} \\\{{RCON_PASSWORD}} \{{`,
      context,
    );
    const result = Result.getOrThrow(rendered);
    assert.strictEqual(
      Redacted.value(result.content),
      String.raw`C:\games\server \server wins \{{RCON_PASSWORD}} {{`,
    );
    assert.isFalse(result.containsSecret);
  });

  it("masks every secret of a preview before rendering, so none is checked or counted", () => {
    const preview = (secret: string, maxBytes?: number) =>
      Templates.preview(
        "{{MOTD}}: {{RCON_PASSWORD}}",
        {
          ...context,
          server: new Map([
            ...context.server,
            ["RCON_PASSWORD", { kind: "secret", value: Redacted.make(secret) }],
          ]),
        },
        maxBytes,
      );
    const shown = `server wins: ${Templates.SECRET_MASK}`;
    const bytes = Templates.utf8Length(shown);
    for (const secret of ["", "hunter2", "two\nlines", "nul\0", "x".repeat(1000)]) {
      assert.deepStrictEqual(
        preview(secret, bytes),
        Result.succeed({ content: shown, containsSecret: true }),
      );
      assert.strictEqual(failure(preview(secret, bytes - 1)), tooLarge(bytes, bytes - 1));
    }
  });

  it("marks host renders holding a secret as secret-bearing", () => {
    const host = Templates.renderForHost("rcon.password={{RCON_PASSWORD}}", context);
    assert.isTrue(Result.getOrUndefined(host)?.containsSecret);
    assert.strictEqual(Redacted.value(Result.getOrThrow(host).content), "rcon.password=hunter2");
  });

  it("fills an optional name left unset with nothing, after every other source", () => {
    const optional: Templates.TemplateContext = {
      ...context,
      optional: new Set(["JOIN_PASSWORD", "MOTD", "ALLOCO_SERVER"]),
    };
    const rendered = Templates.renderForHost(
      "password={{JOIN_PASSWORD}} motd={{MOTD}} name={{ALLOCO_SERVER}}",
      optional,
    );
    assert.strictEqual(
      Redacted.value(Result.getOrThrow(rendered).content),
      "password= motd=server wins name=overridden",
    );
    assert.strictEqual(
      failure(Templates.renderForHost("{{JOIN_PASSWROD}}", optional)),
      "unknown:JOIN_PASSWROD",
    );
  });

  it("refuses unknown names, missing built-ins and unsupported syntax", () => {
    assert.strictEqual(failure(Templates.renderForHost("{{NOPE}}", context)), "unknown:NOPE");
    assert.strictEqual(
      failure(Templates.renderForHost("{{ALLOCO_PORT_RCON}}", context)),
      "unknown:ALLOCO_PORT_RCON",
    );
    assert.strictEqual(
      failure(Templates.renderForHost("{{ALLOCO_DOMAIN}}", context)),
      "missing_builtin:ALLOCO_DOMAIN",
    );
    assert.strictEqual(
      failure(Templates.renderForHost("{{ALLOCO_URL}}", context)),
      "missing_builtin:ALLOCO_URL",
    );
    assert.strictEqual(failure(Templates.parse("{{ MOTD | upper }}")), "syntax:MOTD | upper");
    assert.strictEqual(failure(Templates.parse("{{a.b}}")), "syntax:a.b");
    assert.strictEqual(failure(Templates.parse("tail {{MOTD")), "syntax:");
  });

  it("stops a render as soon as it passes the byte cap, counting UTF-8", () => {
    const valued = (name: string, text: string) => ({
      ...context,
      server: new Map<string, Templates.TemplateValue>([[name, { kind: "value", value: text }]]),
    });
    const big = valued("BIG", Str.repeat(1024 * 1024)("x"));
    const template = Str.repeat(5)("{{BIG}}");
    assert.strictEqual(failure(Templates.renderForHost(template, big)), tooLarge(5 * 1024 * 1024));
    const exact = Templates.renderForHost(Str.repeat(4)("{{BIG}}"), big);
    assert.strictEqual(Redacted.value(Result.getOrThrow(exact).content).length, 4 * 1024 * 1024);
    const wide = valued("WIDE", "é😀");
    assert.strictEqual(Templates.utf8Length("é😀"), 6);
    assert.strictEqual(failure(Templates.renderForHost("{{WIDE}}", wide, 5)), tooLarge(6, 5));
    assert.strictEqual(failure(Templates.renderForHost("{{WIDE}}", wide, 6)), "rendered");
  });

  it("refuses a value that would write lines of its own, unless its name has the line alone", () => {
    const injected = {
      ...context,
      server: new Map<string, Templates.TemplateValue>([
        ["MOTD", { kind: "value", value: "hi\nonline-mode=false" }],
        ["CR", { kind: "value", value: "hi\ronline-mode=false" }],
        ["NUL", { kind: "value", value: "hi\0there" }],
        ["KEY", { kind: "secret", value: Redacted.make("-----BEGIN-----\nabc\n-----END-----") }],
      ]),
    };
    const properties = "online-mode=true\nmotd={{MOTD}}\n";
    assert.strictEqual(failure(Templates.renderForHost(properties, injected)), "value:MOTD");
    assert.strictEqual(failure(Templates.renderForHost("motd={{CR}}", injected)), "value:CR");
    assert.strictEqual(failure(Templates.renderForHost("{{NUL}}", injected)), "value:NUL");
    assert.strictEqual(failure(Templates.renderForHost("{{KEY}} trailing", injected)), "value:KEY");
    const pem = Templates.renderForHost("# key\r\n{{KEY}}\r\nend\n", injected);
    assert.strictEqual(
      Redacted.value(Result.getOrThrow(pem).content),
      "# key\r\n-----BEGIN-----\nabc\n-----END-----\r\nend\n",
    );
  });

  it("lists the names a template fills, once each", () => {
    assert.deepStrictEqual(Result.getOrUndefined(Templates.namesOf("{{A}}{{B}}{{ A }}\\{{C}}")), [
      "A",
      "B",
    ]);
  });

  it("redacts secrets while falling back on inline line breaks or oversized output", () => {
    assert.strictEqual(
      Templates.redact(
        "motd={{MOTD}}\npass={{SECRET}}\n",
        new Map([["MOTD", "hi\ninjected=1"]]),
        new Set(["SECRET"]),
      ),
      Templates.REDACTED_FALLBACK,
    );
    const big = Str.repeat(1024 * 1024)("x");
    assert.strictEqual(
      Templates.redact(Str.repeat(5)("{{BIG}}"), new Map([["BIG", big]]), new Set()),
      Templates.REDACTED_FALLBACK,
    );
  });
});
