/** Saving `master.key` outside the node, which only a signed-in node admin may do. */
import { FileMode, System } from "@alloco/contract";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as Calls from "./ApiCalls.ts";
import { EXIT, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Input from "./FileInput.ts";
import { promptPassword } from "./PasswordPrompt.ts";

const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

const showStatus = Render.answer(System.MasterKeyStatus, (status) =>
  Render.fields([
    ["fingerprint", status.fingerprint],
    ["installation", status.installationId],
    [
      "saved copy",
      status.masterKeyBackedUpAt === null
        ? "never confirmed: run alloco system master-key export"
        : `confirmed ${Render.when(status.masterKeyBackedUpAt)}`,
    ],
  ]),
);

const status = Command.make("status", {}, () =>
  Calls.read((api) => api.system.getMasterKey(), showStatus),
).pipe(
  Command.withDescription(
    "Show the master key's fingerprint and whether an admin confirmed a saved copy; never the key (node.read)",
  ),
);

const save = Effect.fn("MasterKey.save")(function* (file: string, key: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .writeFileString(file, `${key}\n`, { flag: "wx", mode: PRIVATE_FILE })
    .pipe(
      Effect.catch((error) => stop(EXIT.failed, `error: cannot write ${file}: ${error.message}`)),
    );
});

const showKey = Render.answer(System.MasterKey, (exported) =>
  Render.fields([
    ["key", exported.key],
    ["fingerprint", exported.fingerprint],
    ["installation", exported.installationId],
  ]),
);

const exportKey = Command.make(
  "export",
  {
    out: Flag.String("out").pipe(
      Flag.withMetavar("FILE"),
      Flag.withDescription("Write the key to a new file with mode 0600"),
      Flag.optional,
    ),
    show: Flag.Boolean("show").pipe(
      Flag.withDescription("Print the key on stdout, to paste into a password manager"),
      Flag.withDefault(false),
    ),
    ...Input.secretFlags("password", "your account password"),
  },
  ({ out, show, file, env }) =>
    Effect.gen(function* () {
      if (Option.isSome(out) === show) return yield* usage("pass exactly one of --show or --out");
      const given = yield* Input.secret("password", { file, env });
      const password = Option.isSome(given)
        ? given.value
        : yield* promptPassword(
            "Your account password",
            "pass --password-file (- for stdin) or --password-env without a terminal",
          );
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
);

const verify = Command.make(
  "verify",
  {
    ...Input.secretFlags("key", "the saved key"),
    fingerprint: Flag.String("fingerprint").pipe(
      Flag.withMetavar("HEX"),
      Flag.withDescription("The fingerprint saved with the key, to check without the key itself"),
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
);

export const masterKey = Command.make("master-key").pipe(
  Command.withDescription(
    "Save master.key outside the node. Database backups never include it, and their secrets cannot be decrypted without it",
  ),
  Command.withSubcommands([status, exportKey, verify]),
);
