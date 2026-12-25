import { Access, Ids } from "@alloco/contract";
import { MAX_TEXT_CHARS } from "@alloco/mcp/McpToolkit.ts";
import { answers, asAdmin, jsonText, makeVolume, seed } from "@alloco/server/api/TestHttp.ts";
import { ManagedFiles } from "@alloco/server/storage/ManagedFiles.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { mcpFor, mintToken, refusal } from "#TestMcp.ts";

const SECRET_MARKER = "alloco-managed-secret-9e3c1b2a";

const decodeSummary = Schema.decodeUnknownEffect(
  Schema.Struct({
    result: Schema.Struct({
      id: Ids.ManagedFileId,
      target: Schema.String,
      executable: Schema.Boolean,
      bytes: Schema.Int,
      large: Schema.Boolean,
      revision: Schema.Int,
    }),
  }),
);

const decodeManaged = Schema.decodeUnknownEffect(
  Schema.Struct({
    id: Ids.ManagedFileId,
    target: Schema.String,
    executable: Schema.Boolean,
    content: Schema.String,
    bytes: Schema.Int,
    revision: Schema.Int,
  }),
);

layer(TestStore.platform, { buildPerTest: true })("labs/node/McpManagedFiles integration", (it) => {
  it.effect(
    "enforces config permissions, template validation, secret isolation, bounded output, and deliberate revisions against /v1",
    () =>
      TestLifecycle.world(
        (world) =>
          Effect.gen(function* () {
            const { send, cookie } = yield* asAdmin;
            const { project, first } = yield* seed(send, cookie, world.org);
            const volume = yield* makeVolume(send, cookie, project.id, "data");
            yield* TestLifecycle.prepare(world.admin, volume.id);
            const directory = yield* TestLifecycle.mount(first.id, volume.id, "/data");
            const unitId = first.id;
            const unitScope = Access.unitScope(unitId);

            // Store a real secret variable on the unit.
            yield* answers(
              send(`/v1/units/${unitId}/variables`, {
                method: "POST",
                cookie,
                json: {
                  edits: [
                    {
                      op: "set",
                      kind: "secret",
                      key: "RCON_PASSWORD",
                      value: SECRET_MARKER,
                      revision: null,
                    },
                  ],
                },
              }),
              200,
            );

            // Three tokens with distinct rights: data-only, operator (config:read), host (config:write).
            const dataOnly = yield* mintToken(cookie, "data-only", [
              { scope: unitScope, permission: "files.read" },
            ]);
            const operator = yield* mintToken(cookie, "operator", [
              { scope: Access.orgScope(world.org), roleId: Access.OPERATOR_ROLE_ID },
            ]);
            const host = yield* mintToken(cookie, "host", [
              { scope: Access.orgScope(world.org), roleId: Access.HOST_ROLE_ID },
            ]);

            const asDataOnly = yield* mcpFor(dataOnly.secret);
            const asOperator = yield* mcpFor(operator.secret);
            const asHost = yield* mcpFor(host.secret);

            // Data-only token cannot read managed files (needs settings.read) and receives extendUrl.
            const noConfigRead = yield* asDataOnly("alloco_managed_files_list", { unitId }).pipe(
              Effect.flip,
              Effect.flatMap(refusal),
            );
            assert.strictEqual(noConfigRead.status, 403);
            assert.deepStrictEqual(noConfigRead.missing, [
              { kind: "permission", permission: "settings.read", scope: unitScope },
            ]);
            assert.isString(noConfigRead.extendUrl);

            // Operator (settings.read, files.write) cannot create managed files (needs settings.write),
            // nor one that names a secret (needs secrets.manage).
            const noConfigWrite = yield* asOperator("alloco_managed_files_edit", {
              unitId,
              edit: {
                op: "create",
                target: "/data/server.properties",
                content: "rcon.password={{RCON_PASSWORD}}\n",
              },
            }).pipe(Effect.flip, Effect.flatMap(refusal));
            assert.strictEqual(noConfigWrite.status, 403);
            assert.deepStrictEqual(noConfigWrite.missing, [
              { kind: "permission", permission: "settings.write", scope: unitScope },
              { kind: "permission", permission: "secrets.manage", scope: unitScope },
            ]);
            assert.isString(noConfigWrite.extendUrl);

            // Host (settings.write) gets 422 template_error on invalid template syntax.
            const badSyntax = yield* asHost("alloco_managed_files_edit", {
              unitId,
              edit: {
                op: "create",
                target: "/data/broken.conf",
                content: "pass={{UNCLOSED",
              },
            }).pipe(Effect.flip, Effect.flatMap(refusal));
            assert.strictEqual(badSyntax.status, 422);
            assert.strictEqual(badSyntax.problem["code"], "template_error");

            // Non-normalized targets are rejected with 409 managed_file_conflict.
            const badPath = yield* asHost("alloco_managed_files_edit", {
              unitId,
              edit: { op: "create", target: "/data/../escape.conf", content: "x" },
            }).pipe(Effect.flip, Effect.flatMap(refusal));
            assert.strictEqual(badPath.status, 409);
            assert.strictEqual(badPath.problem["code"], "managed_file_conflict");

            // Create a managed file referencing the secret variable + escaped literal `\\{{`.
            const [createdRaw] = yield* asHost("alloco_managed_files_edit", {
              unitId,
              edit: {
                op: "create",
                target: "/data/server.properties",
                content: "rcon.password={{RCON_PASSWORD}}\nliteral=\\{{ok}}\n",
              },
            });
            const created = yield* decodeSummary(createdRaw);
            assert.strictEqual(created.result.revision, 1);
            const createdText = yield* jsonText(createdRaw);
            assert.notInclude(createdText, '"content"');
            const fileId = created.result.id;

            // Duplicate target is rejected with 409 managed_file_conflict (not stale-revision hint).
            const duplicate = yield* asHost("alloco_managed_files_edit", {
              unitId,
              edit: { op: "create", target: "/data/server.properties", content: "dup" },
            }).pipe(Effect.flip, Effect.flatMap(refusal));
            assert.strictEqual(duplicate.status, 409);
            assert.strictEqual(duplicate.problem["code"], "managed_file_conflict");
            assert.notInclude(duplicate.hint, "changed since you read it");

            // A template that names no secret renders none: it is read without asking.
            yield* asHost("alloco_managed_files_edit", {
              unitId,
              edit: {
                op: "create",
                target: "/data/zz-motd.txt",
                content: "motd={{ALLOCO_SERVER}}\n",
              },
            });

            // A second secret file, switched to literal below before any start writes over it.
            const [staleRaw] = yield* asHost("alloco_managed_files_edit", {
              unitId,
              edit: {
                op: "create",
                target: "/data/stale.conf",
                content: "s={{RCON_PASSWORD}}\n",
              },
            });
            const stale = yield* decodeSummary(staleRaw);

            // Render the managed file into the volume, as a start would.
            yield* (yield* ManagedFiles).writeIntoVolumes(unitId, {
              builtins: {
                organisation: "acme",
                project: "main",
                server: "first",
                domain: null,
                ports: [],
              },
            });

            // Operator (config:read) can read the unrendered template via MCP managed file tools
            // without ever seeing the rendered secret, while volume listing hides it and volume read is denied (403).
            const [listed] = yield* asOperator("alloco_managed_files_list", { unitId });
            const [gotRaw] = yield* asOperator("alloco_managed_file_get", { unitId, fileId });
            const got = yield* decodeManaged(gotRaw);
            assert.strictEqual(got.content, "rcon.password={{RCON_PASSWORD}}\nliteral=\\{{ok}}\n");
            const combined = yield* jsonText([listed, gotRaw, createdRaw]);
            assert.notInclude(combined, SECRET_MARKER);

            const [volumeListed] = yield* asOperator("alloco_files_list", {
              unitId,
              path: "/data",
            });
            assert.deepNestedInclude(volumeListed, {
              "entries[0].name": "server.properties",
              "entries[0].managed": "hidden",
              "entries[0].size": 0,
            });

            const volumeReadDenied = yield* asOperator("alloco_files_read", {
              unitId,
              path: "/data/server.properties",
            }).pipe(Effect.flip, Effect.flatMap(refusal));
            assert.strictEqual(volumeReadDenied.status, 403);

            // A token that may reveal the secret reads the rendered file only when it says so.
            const unasked = yield* asHost("alloco_files_read", {
              unitId,
              path: "/data/server.properties",
            }).pipe(Effect.flip, Effect.flatMap(refusal));
            assert.strictEqual(unasked.status, 428);
            assert.include(unasked.hint, "/data/server.properties");
            assert.include(unasked.hint, "includeSecrets: true");
            const unaskedText = yield* jsonText(unasked);
            assert.notInclude(unaskedText, SECRET_MARKER);
            const [asked] = yield* asHost("alloco_files_read", {
              unitId,
              path: "/data/server.properties",
              includeSecrets: true,
            });
            const askedText = yield* jsonText(asked);
            assert.include(askedText, SECRET_MARKER);
            // A search shows lines of the file, so it holds back the same secret.
            const unaskedSearch = yield* asHost("alloco_files_search", {
              unitId,
              path: "/data/server.properties",
              query: "=",
            }).pipe(Effect.flip, Effect.flatMap(refusal));
            assert.strictEqual(unaskedSearch.status, 428);
            const unaskedSearchText = yield* jsonText(unaskedSearch);
            assert.notInclude(unaskedSearchText, SECRET_MARKER);
            const deniedSearch = yield* asOperator("alloco_files_search", {
              unitId,
              path: "/data/server.properties",
              query: "=",
              includeSecrets: true,
            }).pipe(Effect.flip, Effect.flatMap(refusal));
            assert.strictEqual(deniedSearch.status, 403);
            const [askedSearch] = yield* asHost("alloco_files_search", {
              unitId,
              path: "/data/server.properties",
              query: SECRET_MARKER,
              includeSecrets: true,
            });
            const askedSearchText = yield* jsonText(askedSearch);
            assert.include(askedSearchText, SECRET_MARKER);
            const [plain] = yield* asHost("alloco_files_read", {
              unitId,
              path: "/data/zz-motd.txt",
            });
            const plainText = yield* jsonText(plain);
            assert.include(plainText, "motd=first");

            // Switched to literal while the server runs, the rendered secret is still on disk: it
            // still takes the right to reveal it, over HTTP and so over MCP.
            yield* asHost("alloco_managed_files_edit", {
              unitId,
              edit: { op: "update", fileId: stale.result.id, executable: false, revision: 1 },
            });
            const staleRead = yield* asOperator("alloco_files_read", {
              unitId,
              path: "/data/stale.conf",
              includeSecrets: true,
            }).pipe(Effect.flip, Effect.flatMap(refusal));
            assert.strictEqual(staleRead.status, 403);
            const staleText = yield* jsonText(staleRead);
            assert.notInclude(staleText, SECRET_MARKER);

            // Update with current revision succeeds, bumps revision to 2, and keeps response bounded.
            const [updatedRaw] = yield* asHost("alloco_managed_files_edit", {
              unitId,
              edit: { op: "update", fileId, executable: true, revision: 1 },
            });
            const updated = yield* decodeSummary(updatedRaw);
            assert.strictEqual(updated.result.revision, 2);
            assert.strictEqual(updated.result.executable, true);

            // Stale update & stale delete both fail 409 stale_revision with stale hint.
            const staleUpdate = yield* asHost("alloco_managed_files_edit", {
              unitId,
              edit: { op: "update", fileId, content: "stale", revision: 1 },
            }).pipe(Effect.flip, Effect.flatMap(refusal));
            assert.strictEqual(staleUpdate.status, 409);
            assert.strictEqual(staleUpdate.problem["code"], "stale_revision");
            assert.include(staleUpdate.hint, "Read it again");

            const staleDelete = yield* asHost("alloco_managed_files_edit", {
              unitId,
              edit: { op: "delete", fileId, revision: 1 },
            }).pipe(Effect.flip, Effect.flatMap(refusal));
            assert.strictEqual(staleDelete.status, 409);
            assert.strictEqual(staleDelete.problem["code"], "stale_revision");
            assert.include(staleDelete.hint, "Read it again");

            // Bounded read: a file > MAX_TEXT_CHARS can be created (returns metadata only),
            // listed without content, and is refused 413 on alloco_managed_file_get.
            const bigText = "z".repeat(MAX_TEXT_CHARS + 1);
            const [bigCreatedRaw] = yield* asHost("alloco_managed_files_edit", {
              unitId,
              edit: { op: "create", target: "/etc/large.txt", content: bigText },
            });
            const bigCreated = yield* decodeSummary(bigCreatedRaw);
            assert.strictEqual(bigCreated.result.bytes, MAX_TEXT_CHARS + 1);
            const bigCreatedText = yield* jsonText(bigCreatedRaw);
            assert.notInclude(bigCreatedText, "zzzz");

            const bigRead = yield* asOperator("alloco_managed_file_get", {
              unitId,
              fileId: bigCreated.result.id,
            }).pipe(Effect.flip, Effect.flatMap(refusal));
            assert.strictEqual(bigRead.status, 413);

            // Delete with current revision succeeds, returns null, and redacts the rendered secret in place.
            const deleted = yield* asHost("alloco_managed_files_edit", {
              unitId,
              edit: { op: "delete", fileId, revision: 2 },
            });
            assert.deepStrictEqual(deleted, [{ result: null }]);
            const onDisk = yield* TestLifecycle.onHost(`${directory}/server.properties`);
            assert.strictEqual(onDisk, "rcon.password=<REDACTED_BY_ALLOCO>\nliteral={{ok}}\n");

            // Reading the deleted file now returns 404.
            const afterDelete = yield* asOperator("alloco_managed_file_get", {
              unitId,
              fileId,
            }).pipe(Effect.flip, Effect.flatMap(refusal));
            assert.strictEqual(afterDelete.status, 404);
          }),
        { helpers: () => Effect.succeed({ exitCode: 0, logs: "" }) },
      ),
  );
});
