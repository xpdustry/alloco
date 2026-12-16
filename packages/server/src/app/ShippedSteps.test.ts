/**
 * Shipped install steps that replace what a server already has, run by `sh` as a worker runs them,
 * on archives that fail half way: what the server had must stay whole.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeProcess from "node:process";

import { FileMode } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import * as Parser from "#recipe-format/Parser.ts";

import * as BuiltinRecipes from "./BuiltinRecipes.ts";

const EXECUTABLE = FileMode.of({ owner: { r: true, w: true, x: true } });

/** The script of the shipped `slug`'s install step called `name`. */
const scriptOf = (slug: string, name: string) => {
  const parsed = Parser.parseNew(
    NodeFS.readFileSync(`${BuiltinRecipes.DEFAULT_DIR}/${slug}.yaml`, "utf8"),
  );
  if (Result.isFailure(parsed)) return assert.fail(parsed.failure.message);
  const step = parsed.success.recipe.install.find((each) => each.name === name);
  if (step === undefined || !("shell" in step)) return assert.fail(`${slug} has no ${name} step`);
  return step.shell.script;
};

/** A volume root to run steps in, with `bin` ahead of this host's PATH for stand-ins. */
const volume = () => {
  const root = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/alloco-shipped-steps-`);
  NodeFS.mkdirSync(`${root}/bin`);
  NodeFS.mkdirSync(`${root}/data/.alloco/tmp`, { recursive: true });
  const stand = (command: string, script: string) =>
    NodeFS.writeFileSync(`${root}/bin/${command}`, `#!/bin/sh\n${script}`, { mode: EXECUTABLE });
  const run = (script: string) => {
    const ran = NodeChildProcess.spawnSync("sh", ["-eu", "-c", script], {
      cwd: `${root}/data`,
      env: {
        // oxlint-disable-next-line effecttsgo/process-env -- the shell finds tar where this host keeps it
        PATH: `${root}/bin:${NodeProcess.env["PATH"]}`,
        ALLOCO_SCRATCH: `${root}/data/.alloco`,
        TMPDIR: `${root}/data/.alloco/tmp`,
      },
      encoding: "utf8",
    });
    return { code: ran.status, output: `${ran.stdout}${ran.stderr}` };
  };
  const read = (path: string) =>
    NodeFS.existsSync(`${root}/data/${path}`)
      ? NodeFS.readFileSync(`${root}/data/${path}`, "utf8")
      : undefined;
  const write = (path: string, content: string) => {
    NodeFS.mkdirSync(`${root}/data/${path}`.replace(/\/[^/]*$/u, ""), { recursive: true });
    NodeFS.writeFileSync(`${root}/data/${path}`, content);
  };
  const removed = () => NodeFS.rmSync(root, { recursive: true, force: true });
  return { root, stand, run, read, write, removed };
};

describe("shipped install steps", () => {
  it("swaps TShock in whole, keeping what the owner added and none of the old TShock", () => {
    const at = volume();
    try {
      /** A TShock tar as `download` leaves it: TShock.Server holding `version`, and `files`. */
      const release = (version: string, files: ReadonlyArray<string>, server = true) => {
        const tree = `${at.root}/release-${version}`;
        NodeFS.mkdirSync(`${tree}/ServerPlugins`, { recursive: true });
        // Large enough that a tar cut in half ends inside it.
        if (server) {
          NodeFS.writeFileSync(`${tree}/TShock.Server`, version.repeat(40_000), {
            mode: EXECUTABLE,
          });
        }
        for (const file of files) NodeFS.writeFileSync(`${tree}/${file}`, version);
        const tar = `${at.root}/tshock-${version}.tar`;
        const made = NodeChildProcess.spawnSync("tar", ["-cf", tar, "-C", tree, "."]);
        assert.strictEqual(made.status, 0, String(made.stderr));
        return tar;
      };
      /** What the download step leaves: the zip, here the tar itself, which `unzip` copies out. */
      const downloaded = (tar: string) => {
        NodeFS.mkdirSync(`${at.root}/data/.alloco/tshock`, { recursive: true });
        NodeFS.copyFileSync(tar, `${at.root}/data/.alloco/tshock/tshock.zip`);
      };
      at.stand("unzip", 'cp "$2" "$4/TShock.tar"\n');
      const unpack = scriptOf("terraria", "Unpack TShock beside the old one, then swap them");
      const serverOf = () => at.read("server/TShock.Server")?.slice(0, 2);

      downloaded(release("v1", ["ServerPlugins/TShockAPI.dll", "Old.dll"]));
      assert.strictEqual(at.run(unpack).code, 0);
      assert.strictEqual(serverOf(), "v1");
      at.write("server/ServerPlugins/Mine.dll", "mine");
      at.write("tshock/config.json", '{ "Settings": { "ServerPassword": "dummy" } }');

      // A tar cut short: tar fails, and the server is the one it was.
      const v2 = release("v2", ["ServerPlugins/TShockAPI.dll", "New.dll"]);
      downloaded(v2);
      const whole = NodeFS.readFileSync(v2);
      NodeFS.writeFileSync(
        `${at.root}/data/.alloco/tshock/tshock.zip`,
        whole.subarray(0, whole.length / 2),
      );
      assert.notStrictEqual(at.run(unpack).code, 0, "a cut tar fails the step");
      assert.strictEqual(serverOf(), "v1", "the old TShock is whole");
      assert.strictEqual(at.read("server/Old.dll"), "v1");
      assert.strictEqual(at.read("server/ServerPlugins/Mine.dll"), "mine");

      // A release with nothing to run is refused the same way.
      downloaded(release("v3", ["New.dll"], false));
      const empty = at.run(unpack);
      assert.notStrictEqual(empty.code, 0);
      assert.include(empty.output, "TShock's download has no TShock.Server to run");
      assert.strictEqual(serverOf(), "v1");

      // A swap cut short, between the two renames: the next run puts the old one back first.
      NodeFS.mkdirSync(`${at.root}/data/.alloco/tshock`, { recursive: true });
      NodeFS.renameSync(`${at.root}/data/server`, `${at.root}/data/.alloco/tshock/old`);
      downloaded(v2);
      const swapped = at.run(unpack);
      assert.strictEqual(swapped.code, 0, swapped.output);
      assert.strictEqual(serverOf(), "v2");
      assert.strictEqual(at.read("server/New.dll"), "v2");
      assert.isUndefined(at.read("server/Old.dll"), "the old TShock's own files go");
      assert.strictEqual(at.read("server/ServerPlugins/TShockAPI.dll"), "v2");
      assert.strictEqual(at.read("server/ServerPlugins/Mine.dll"), "mine", "the owner's stay");
      assert.include(at.read("tshock/config.json") ?? "", '"dummy"', "its settings are left alone");
      assert.isFalse(NodeFS.existsSync(`${at.root}/data/.alloco/tshock`), "nothing is left beside");
    } finally {
      at.removed();
    }
  });

  it("writes velocity.toml only from a whole default, never from a failed unzip", () => {
    const at = volume();
    try {
      at.write("velocity.jar", "a jar");
      const write = scriptOf("velocity", "Write velocity.toml once, with modern forwarding");
      // An unzip that stops half way, after the line the step looks for.
      at.stand("unzip", "echo 'player-info-forwarding-mode = \"none\"'\nexit 2\n");
      assert.notStrictEqual(at.run(write).code, 0, "a failed unzip fails the step");
      assert.isUndefined(at.read("velocity.toml"), "no cut file is left for the next run to keep");

      at.stand(
        "unzip",
        'printf \'bind = "0.0.0.0:25577"\\nplayer-info-forwarding-mode = "none"\\n\'\n',
      );
      assert.strictEqual(at.run(write).code, 0);
      assert.strictEqual(
        at.read("velocity.toml"),
        'bind = "0.0.0.0:25577"\nplayer-info-forwarding-mode = "MODERN"\n',
      );
    } finally {
      at.removed();
    }
  });
});
