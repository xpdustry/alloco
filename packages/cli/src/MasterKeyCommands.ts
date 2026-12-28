/** Saving `master.key` outside the node, which only a signed-in node admin may do. */
import { FileMode, System } from "@alloco/contract";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as Calls from "./ApiCalls.ts";
import * as Args from "./CliArgs.ts";
import { EXIT, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Res from "./CliResource.ts";
import * as Input from "./FileInput.ts";
import { givenOr, ownPassword } from "./PasswordPrompt.ts";

const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

const showStatus = Render.fieldsAnswer(System.MasterKeyStatus, (status) => [
  ["fingerprint", status.fingerprint],
  ["installation", status.installationId],
  [
    "saved copy",
    status.masterKeyBackedUpAt === null
      ? "never confirmed: run alloco system master-key export"
      : `confirmed ${Render.when(status.masterKeyBackedUpAt)}`,
  ],
]);

const save = Effect.fn("MasterKey.save")(function* (file: string, key: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .writeFileString(file, `${key}\n`, { flag: "wx", mode: PRIVATE_FILE })
    .pipe(
      Effect.catch((error) => stop(EXIT.failed, `error: cannot write ${file}: ${error.message}`)),
    );
});

const showKey = Render.fieldsAnswer(System.MasterKey, (exported) => [
  ["key", exported.key],
  ["fingerprint", exported.fingerprint],
  ["installation", exported.installationId],
]);

export const masterKey = Res.group(
  "master-key",
  "Save master.key outside the node. Database backups never include it, and their secrets cannot be decrypted without it",
  [
    Res.readCmd(
      "status",
      "Show the master key's fingerprint and whether an admin confirmed a saved copy; never the key (node.read)",
      {},
      (api) => api.system.getMasterKey(),
      showStatus,
    ),
    Command.make(
      "export",
      {
        out: Flag.String("out").pipe(
          Flag.withMetavar("FILE"),
          Flag.withDescription("Write the key to a new file with mode 0600"),
          Flag.optional,
        ),
        show: Args.boolFlag("show", "Print the key on stdout, to paste into a password manager"),
        ...Input.secretFlags("password", "your account password"),
      },
      ({ out, show, file, env }) =>
        Effect.gen(function* () {
          if (Option.isSome(out) === show)
            return yield* usage("pass exactly one of --show or --out");
          const password = yield* givenOr({ file, env }, ownPassword);
          const exported = yield* Calls.send((api) =>
            api.system.exportMasterKey({ payload: { password: Redacted.value(password) } }),
          );
          if (Option.isNone(out)) yield* showKey(exported);
          else {
            yield* save(out.value, exported.key);
            yield* Render.done(`saved the master key to ${out.value}`, {
              file: out.value,
              fingerprint: exported.fingerprint,
              installationId: exported.installationId,
            });
          }
          yield* Render.err(
            "Once it is in your password manager, run alloco system master-key verify.",
          );
        }),
    ).pipe(
      Command.withDescription(
        "Export master.key to save outside the node. Asks for your password again (node admin, signed in as a person: never with a token)",
      ),
    ),
    Command.make(
      "verify",
      {
        ...Input.secretFlags("key", "the saved key"),
        fingerprint: Flag.String("fingerprint").pipe(
          Flag.withMetavar("HEX"),
          Flag.withDescription(
            "The fingerprint saved with the key, to check without the key itself",
          ),
          Flag.optional,
        ),
      },
      ({ file, env, fingerprint }) =>
        Effect.gen(function* () {
          const key = yield* Input.secret("key", { file, env });
          if (Option.isSome(key) === Option.isSome(fingerprint)) {
            return yield* usage("pass exactly one of --key-file, --key-env or --fingerprint");
          }
          const payload = Option.isSome(fingerprint)
            ? { fingerprint: fingerprint.value.trim().toLowerCase() }
            : { key: Option.match(key, { onNone: () => "", onSome: Redacted.value }) };
          const confirmed = yield* Calls.send((api) => api.system.confirmMasterKey({ payload }));
          yield* showStatus(confirmed);
        }),
    ).pipe(
      Command.withDescription(
        "Check a saved copy against the node's key and record that it exists, which ends the reminder (node admin, signed in as a person)",
      ),
    ),
  ],
);
