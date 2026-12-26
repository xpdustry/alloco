import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

import { loopbackServers } from "./loopbackServers.ts";
import { namespaceEffectImports } from "./namespaceEffectImports.ts";
import { namespaceLibraryImports } from "./namespaceLibraryImports.ts";
import { namespaceNodeImports } from "./namespaceNodeImports.ts";
import { noAuthorizedAssertion } from "./noAuthorizedAssertion.ts";
import { noDirectCaddyLoad } from "./noDirectCaddyLoad.ts";
import { noDirectFetchInUi } from "./noDirectFetchInUi.ts";
import { noModuleMocking } from "./noModuleMocking.ts";
import { noRawBytesUnits } from "./noRawBytesUnits.ts";
import { noRawWriteTx } from "./noRawWriteTx.ts";
import { noUnmaskedOutput } from "./noUnmaskedOutput.ts";
import { noUnredactedSecretLog } from "./noUnredactedSecretLog.ts";
import { serviceModuleShape } from "./serviceModuleShape.ts";
import { wireSchemaIdentifier } from "./wireSchemaIdentifier.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });

tester.run("loopback-servers", loopbackServers, {
  valid: [
    `NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 });`,
    `NodeHttpServer.layer(createServer, { host, port });`,
    `BunSocketServer.make({ path });`,
    `BunSocketServer.make({ host: HOST, port });`,
    `BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 });`,
    `Layer.provide(BunHttpServer.layerTest);`,
    `Layer.provide(NodeHttpServer.layerTest);`,
    `Layer.succeed(Config, { port: 80 });`,
  ],
  invalid: [
    {
      code: `BunHttpServer.layer({ host: "127.0.0.1", port: 0 });`,
      errors: [{ message: /set hostname/u }],
    },
    {
      code: `NodeHttpServer.layer(createServer, { port: 0 });`,
      errors: [{ message: /set host/u }],
    },
    {
      code: `BunSocketServer.make({ host: "0.0.0.0", port: 9000 });`,
      errors: [{ message: /set host/u }],
    },
    { code: `NodeHttpServer.layer(createServer, { host: "::", port: 80 });`, errors: 1 },
    { code: `BunHttpServer.layer({ hostname: "::", port: 80 });`, errors: 1 },
  ],
});

tester.run("namespace-node-imports", namespaceNodeImports, {
  valid: [
    `import * as NodeFS from "node:fs";
     import * as NodeFSP from "node:fs/promises";
     import * as NodeChildProcess from "node:child_process";
     import * as BunFFI from "bun:ffi";
     import * as BunSqlite from "bun:sqlite";
     import type * as NodeHttp from "node:http";`,
    `import * as Effect from "effect/Effect";`,
  ],
  invalid: [
    {
      code: `import { readFile } from "node:fs/promises";`,
      errors: [{ message: "Import node:fs/promises as `import * as NodeFSP`." }],
    },
    {
      code: `import * as NodeOs from "node:os";`,
      errors: [{ message: "Import node:os as `import * as NodeOS`." }],
    },
    {
      code: `import { dlopen } from "bun:ffi";`,
      errors: [{ message: "Import bun:ffi as `import * as BunFFI`." }],
    },
  ],
});

tester.run("namespace-effect-imports", namespaceEffectImports, {
  valid: [
    `import * as Effect from "effect/Effect";`,
    `import { pipe } from "effect/Function";`,
    `import { HttpApi, HttpApiEndpoint } from "effect/http-api";`,
    `import * as BunRuntime from "@effect/platform-bun/BunRuntime";`,
  ],
  invalid: [
    {
      code: `import { succeed } from "effect/Effect";`,
      errors: [{ message: "Import effect/Effect as `import * as Effect`." }],
    },
    {
      code: `import * as Effect from "effect/Effect"; import { Schema as S } from "effect/Schema";`,
      errors: [{ message: "Import effect/Schema as `import * as Schema`." }],
    },
  ],
});

tester.run("namespace-library-imports", namespaceLibraryImports, {
  valid: [
    `import * as Yaml from "yaml";
     import type * as Yauzl from "yauzl";`,
    `import { describe, it } from "vitest";
     import { RuleTester } from "oxlint/plugins-dev";
     import { defineRule } from "@oxlint/plugins";
     import { Api } from "@alloco/contract";`,
    `import { succeed } from "effect/Effect";
     import { readFile } from "node:fs";
     import { Database } from "bun:sqlite";
     import { layer } from "./Engine.ts";
     import { Service } from "#store/Service.ts";`,
  ],
  invalid: [
    {
      code: `import { parse } from "yaml";`,
      errors: [{ message: "Import yaml as `import * as Yaml`." }],
    },
    {
      code: `import * as yauzl from "yauzl";`,
      errors: [{ message: "Import yauzl as `import * as Yauzl`." }],
    },
  ],
});

const SERVICE = `
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export interface Shape {
  readonly ping: Effect.Effect<void>;
}

export class Logger extends Context.Service<Logger, Shape>()("alloco/observability/Logger") {}

const make = Effect.succeed({ ping: Effect.void } satisfies Shape);

export const layer = Layer.effect(Logger, make);
export const layerFake = Layer.succeed(Logger, { ping: Effect.void });
`;

tester.run("service-module-shape", serviceModuleShape, {
  valid: [
    { code: SERVICE, filename: "packages/core/src/observability/Logger.ts" },
    {
      code: SERVICE.replace("alloco/observability/Logger", "alloco/cli/Logger"),
      filename: "packages/cli/src/Logger.ts",
    },
    {
      code: SERVICE.replace("alloco/observability/Logger", "alloco/units/Logger"),
      filename: "packages/server/src/units/reconciler/Logger.ts",
    },
    {
      code: SERVICE.replace(
        "const make = Effect.succeed({ ping: Effect.void } satisfies Shape);\n",
        "",
      )
        .replace("Layer.effect(Logger, make)", "Layer.effect(Logger, Live.make({ level: 1 }))")
        .replace(
          'import * as Layer from "effect/Layer";',
          'import * as Layer from "effect/Layer";\nimport * as Live from "./Live.ts";',
        ),
      filename: "packages/core/src/observability/Logger.ts",
    },
    {
      code: SERVICE.replace(
        "const make = Effect.succeed({ ping: Effect.void } satisfies Shape);\n",
        "",
      )
        .replace(
          "export const layer = Layer.effect(Logger, make);",
          "export const layer = (level: number) => Layer.effect(Logger, Live.make({ level })).pipe(Layer.provide(dep));",
        )
        .replace(
          'import * as Layer from "effect/Layer";',
          'import * as Layer from "effect/Layer";\nimport * as Live from "./Live.ts";',
        ),
      filename: "packages/core/src/observability/Logger.ts",
    },
    { code: SERVICE, filename: "oxlint/fixture.ts" },
    { code: `export class Plain extends Base {}`, filename: "packages/server/src/store/Plain.ts" },
  ],
  invalid: [
    {
      code: SERVICE,
      filename: "packages/server/src/store/Logger.ts",
      errors: [{ message: /Name the service "alloco\/store\/Logger"/u }],
    },
    {
      code: SERVICE.replace(`"alloco/observability/Logger"`, "`alloco/observability/Logger`"),
      filename: "packages/core/src/observability/Logger.ts",
      errors: [{ message: /Name the service/u }],
    },
    {
      code: SERVICE.replace(
        "Context.Service<Logger, Shape>",
        "Context.Service<Logger, { readonly ping: Effect.Effect<void> }>",
      ),
      filename: "packages/core/src/observability/Logger.ts",
      errors: [{ message: /Declare `interface Shape`/u }],
    },
    {
      code: SERVICE.replace("export class Logger", "class Logger"),
      filename: "packages/core/src/observability/Logger.ts",
      errors: [{ message: "Export Logger." }],
    },
    {
      code: SERVICE.replace("const make = ", "const build = ").replace(", make)", ", build)"),
      filename: "packages/core/src/observability/Logger.ts",
      errors: [{ message: /const make/u }],
    },
    {
      code: SERVICE.replace(
        "const make = Effect.succeed({ ping: Effect.void } satisfies Shape);\n",
        "",
      )
        .replace("Layer.effect(Logger, make)", "Layer.effect(Logger, Live.make)")
        .replace(
          'import * as Layer from "effect/Layer";',
          'import * as Layer from "effect/Layer";\nimport type * as Live from "./Live.ts";',
        ),
      filename: "packages/core/src/observability/Logger.ts",
      errors: [{ message: /const make/u }],
    },
    {
      code: SERVICE.replace(
        "const make = Effect.succeed({ ping: Effect.void } satisfies Shape);\n",
        "",
      )
        .replace("Layer.effect(Logger, make)", "Layer.effect(Logger, Live.build)")
        .replace(
          'import * as Layer from "effect/Layer";',
          'import * as Layer from "effect/Layer";\nimport * as Live from "./Live.ts";',
        ),
      filename: "packages/core/src/observability/Logger.ts",
      errors: [{ message: /const make/u }],
    },
    {
      code: SERVICE.replace(
        "const make = Effect.succeed({ ping: Effect.void } satisfies Shape);\n",
        "",
      ).replace(
        "export class Logger",
        "const make = Effect.succeed({ ping: Effect.void });\nexport class Logger",
      ),
      filename: "packages/core/src/observability/Logger.ts",
      errors: [{ message: /const make/u }],
    },
    {
      code: SERVICE.replace(
        "const make = Effect.succeed({ ping: Effect.void } satisfies Shape);\n",
        "",
      )
        .replace(
          "Layer.effect(Logger, make)",
          "Layer.effect(Logger, Effect.map(Ref.make(0), (ref) => ({ ping: Ref.set(ref, 1) })))",
        )
        .replace(
          'import * as Layer from "effect/Layer";',
          'import * as Layer from "effect/Layer";\nimport * as Ref from "effect/Ref";',
        ),
      filename: "packages/core/src/observability/Logger.ts",
      errors: [{ message: /const make/u }],
    },
    {
      code: SERVICE.replace(
        "const make = Effect.succeed({ ping: Effect.void } satisfies Shape);\n",
        "",
      )
        .replace(
          "export const layer = Layer.effect(Logger, make);",
          "export const helper = Live.make(), layer = Layer.effect(Logger, Effect.succeed({ ping: Effect.void }));",
        )
        .replace(
          'import * as Layer from "effect/Layer";',
          'import * as Layer from "effect/Layer";\nimport * as Live from "./Live.ts";',
        ),
      filename: "packages/core/src/observability/Logger.ts",
      errors: [{ message: /const make/u }],
    },
    {
      code: SERVICE.replace(
        "const make = Effect.succeed({ ping: Effect.void } satisfies Shape);\n",
        "",
      )
        .replace(
          "Layer.effect(Logger, make)",
          "Layer.effect(Logger, Effect.map(Live.make(), (x) => x))",
        )
        .replace(
          'import * as Layer from "effect/Layer";',
          'import * as Layer from "effect/Layer";\nimport * as Live from "./Live.ts";',
        ),
      filename: "packages/core/src/observability/Logger.ts",
      errors: [{ message: /const make/u }],
    },
    {
      code: SERVICE.replace("export const layer = ", "export const live = "),
      filename: "packages/core/src/observability/Logger.ts",
      errors: [{ message: /export const layer/u }],
    },
    {
      code: `${SERVICE}\nexport class Other extends Context.Service<Other, Shape>()("alloco/observability/Other") {}`,
      filename: "packages/core/src/observability/Logger.ts",
      errors: [{ message: "One service per module: move Other into its own file." }],
    },
  ],
});

tester.run("no-authorized-assertion", noAuthorizedAssertion, {
  valid: [
    {
      code: `const proof = x as Authorized<"unit.start">;`,
      filename: "packages/server/src/access/Authorizer.ts",
    },
    `const run = (proof: Authorized<"unit.start">) => proof.targets;`,
    `const value = x as Granted;`,
  ],
  invalid: [
    { code: `const proof = x as Authorized<"unit.start">;`, errors: 1 },
    { code: `const proof = <Authorized<"a", "b">>x;`, errors: 1 },
    { code: `const proof = x satisfies Authorized<"a">;`, errors: 1 },
    { code: `type Any = Authorized<any>;`, errors: [{ message: /An `any`/u }] },
    { code: `let proof!: Authorized<"a">;`, errors: [{ message: /definite/u }] },
    { code: `declare const proof: Authorized<"a">;`, errors: [{ message: /A declaration/u }] },
    {
      code: `class Holder { declare proof: Authorized<"a">; }`,
      errors: [{ message: /A field without a value/u }],
    },
  ],
});

tester.run("no-raw-write-tx", noRawWriteTx, {
  valid: [
    { code: `writeDb.withTransaction(effect);`, filename: "packages/server/src/store/Commit.ts" },
    { code: `sql.afterCommit(hook);`, filename: "packages/server/src/store/Commit.test.ts" },
    `readDb.withTransaction(snapshot);`,
    `function* f() { const sql = yield* WriteSql; sql.withTransaction(savepoint); }`,
    `function* f() { const sql = yield* WriteDb; } function g(sql) { sql.withTransaction(snapshot); }`,
    `coordinator.commit(effect);`,
  ],
  invalid: [
    { code: `WriteDb.withTransaction(effect);`, errors: [{ message: /CommitCoordinator/u }] },
    { code: `writeDb.withTransaction(effect);`, errors: 1 },
    { code: `store.writer.withTransaction(effect);`, errors: 1 },
    { code: `function* f() { (yield* WriteDb).withTransaction(effect); }`, errors: 1 },
    {
      code: `function* f() { const sql = yield* WriteDb; sql.withTransaction(effect); }`,
      errors: 1,
    },
    { code: `sql.afterCommit(() => publish());`, errors: [{ message: /afterCommit/u }] },
  ],
});

tester.run("wire-schema-identifier", wireSchemaIdentifier, {
  valid: [
    `export const Healthz = Schema.Struct({ ok: Schema.Boolean }).annotate({ identifier: "Healthz" });`,
    `export const UnitState = Schema.Literals(["running", "stopped"]).annotate({ identifier: "UnitState", description: "x" });`,
    `export const Quoted = Schema.Struct({}).annotate({ "identifier": "Quoted" });`,
    `export const OrgId = Ids.schema("org");`,
    `const Local = Schema.Struct({});`,
    `export class Unit extends Schema.Class<Unit>("Unit")({ id: Schema.String }) {}`,
    `export const Pick = Schema.String.pipe(Schema.check(x), Schema.brand("Pick")).annotate({ identifier: "Pick" });`,
  ],
  invalid: [
    {
      code: `export const Healthz = Schema.Struct({ ok: Schema.Boolean });`,
      errors: [{ message: /Annotate Healthz with/u }],
    },
    {
      code: `export const Healthz = Schema.Struct({ ok: Schema.Boolean.annotate({ identifier: "Healthz" }) });`,
      errors: 1,
    },
    {
      code: `export const Values = Schema.Array(Schema.String.annotate({ identifier: "Values" }));`,
      errors: [{ message: /Annotate Values with/u }],
    },
    {
      code: `export const Healthz = Schema.Struct({}).annotate({ identifier: "Health" });`,
      errors: [
        {
          message: `Healthz's identifier is "Health"; name it "Healthz" so the OpenAPI $ref matches the export.`,
        },
      ],
    },
    { code: `export const Name = Schema.String;`, errors: 1 },
  ],
});

tester.run("no-direct-caddy-load", noDirectCaddyLoad, {
  valid: [
    { code: `caddy.load(config);`, filename: "packages/server/src/domains/CaddyLoads.ts" },
    { code: `caddy.load(config);`, filename: "packages/server/src/domains/Caddy.test.ts" },
    `caddy.get("/config/");`,
    `module.load(path);`,
  ],
  invalid: [
    {
      code: `caddy.load(config);`,
      filename: "packages/server/src/domains/DomainService.ts",
      errors: [{ message: /Caddy sync/u }],
    },
    { code: `this.caddyClient.load(config);`, errors: 1 },
    { code: `Caddy.load(config);`, filename: "packages/server/src/domains/Caddy.ts", errors: 1 },
  ],
});

tester.run("no-unmasked-output", noUnmaskedOutput, {
  valid: [
    { code: `Brand.nominal<MaskedBytes>();`, filename: "packages/runtime/src/engine/Masking.ts" },
    { code: `ownText("a");`, filename: "packages/server/src/builds/BuildSteps.ts" },
    {
      code: `Fifo.reader(libc, path);`,
      filename: "packages/runtime/src/engine/containerd/Consoles.ts",
    },
    { code: `ownText("a");`, filename: "packages/server/src/builds/BuildLogs.test.ts" },
    `const lines: ReadonlyArray<MaskedText> = [mask.text(line)];`,
  ],
  invalid: [
    { code: `Brand.nominal<MaskedBytes>();`, errors: [{ message: /without masking/u }] },
    { code: `Masking.MaskedText.make(text);`, errors: 1 },
    { code: `Masking.ownText(line);`, errors: [{ message: /alloco writes/u }] },
    {
      code: `Fifo.reader(libc, path);`,
      filename: "packages/server/src/units/UnitExec.ts",
      errors: [{ message: /Consoles/u }],
    },
  ],
});

tester.run("no-unredacted-secret-log", noUnredactedSecretLog, {
  valid: [
    `Effect.log("token", token);`,
    `const header = \`Bearer \${Redacted.value(token)}\`;`,
    `const buildHeader = () => Redacted.value(token);`,
    `fetchWith({ password: Redacted.value(password) });`,
  ],
  invalid: [
    {
      code: `Effect.log("token", Redacted.value(token));`,
      errors: [{ message: /Effect\.log keeps/u }],
    },
    {
      code: `logger.emit("auth.failed", { token: Redacted.value(token) });`,
      errors: [{ message: /logger\.emit keeps/u }],
    },
    { code: `Effect.failSync(() => Redacted.value(secret));`, errors: 1 },
    {
      code: `new NotFound({ id: Redacted.value(secret) });`,
      errors: [{ message: /new NotFound/u }],
    },
    { code: `Effect.logError(\`failed for \${Redacted.value(key)}\`);`, errors: 1 },
    { code: `console.error({ key: Redacted.value(key) });`, errors: 1 },
    { code: `audit.record({ value: Redacted.value(secret) });`, errors: 1 },
    {
      code: `new EngineError({ detail: Redacted.value(secret) });`,
      errors: [{ message: /new EngineError/u }],
    },
    { code: `Effect.fail(Redacted.value(secret));`, errors: 1 },
    { code: `Effect.annotateLogs("secret", Redacted.value(secret));`, errors: 1 },
  ],
});

tester.run("no-direct-fetch-in-ui", noDirectFetchInUi, {
  valid: [
    { code: `fetch("/v1/healthz");`, filename: "packages/panel/src/api/PanelApi.ts" },
    { code: `new EventSource("/v1/events");`, filename: "packages/panel/src/api/LiveEvents.ts" },
    { code: `client.health.healthz();`, filename: "packages/panel/src/fleet/Fleet.ts" },
  ],
  invalid: [
    {
      code: `fetch("/v1/healthz");`,
      filename: "packages/panel/src/fleet/Fleet.ts",
      errors: [{ message: /Do not call fetch\(\)/u }],
    },
    { code: `window.fetch("/v1");`, filename: "packages/panel/src/App.ts", errors: 1 },
    {
      code: `new EventSource("/v1/events");`,
      filename: "packages/panel/src/fleet/Fleet.ts",
      errors: 1,
    },
    {
      code: `new globalThis.WebSocket(url);`,
      filename: "packages/panel/src/console/ConsolePanel.ts",
      errors: 1,
    },
  ],
});

tester.run("no-raw-bytes-units", noRawBytesUnits, {
  valid: [
    `h.span("512 MiB of 2 GiB");`,
    `const unit = "TiB";`,
    `const locale = new Intl.NumberFormat("en-GB");`,
    `const id = "MBR"; const word = "GBP";`,
  ],
  invalid: [
    {
      code: `h.span("512 MB");`,
      errors: [{ message: /Write MiB, not MB/u }],
    },
    { code: `const label = "2GB";`, errors: [{ message: /Write GiB, not GB/u }] },
    { code: `const label = \`\${n} TB free\`;`, errors: 1 },
    { code: `const units = ["kB", "KB"];`, errors: 2 },
  ],
});

tester.run("no-module-mocking", noModuleMocking, {
  valid: [
    `import { vi } from "vitest"; vi.fn();`,
    `import { vi } from "vitest"; vi.spyOn(object, "method");`,
    `const vi = { mock() {} }; vi.mock("x");`,
  ],
  invalid: [
    {
      code: `import { vi } from "vitest"; vi.mock("#engine/Client.ts");`,
      errors: [{ message: /Layer fake/u }],
    },
    { code: `vi.doMock("./x.ts");`, errors: 1 },
    { code: `import { vi } from "vitest"; vi["mock"]("./x.ts");`, errors: 1 },
  ],
});
