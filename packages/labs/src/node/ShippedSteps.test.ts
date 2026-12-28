/**
 * Shipped install steps that replace what a server already has, run by `sh` as a worker runs them,
 * on archives that fail half way: what the server had must stay whole. And Terraria's config, as
 * the node renders it before a start.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeProcess from "node:process";

import { FileMode, RecipeFormat } from "@alloco/contract";
import * as BuiltinRecipes from "@alloco/server/app/BuiltinRecipes.ts";
import * as Parser from "@alloco/server/recipes/format/Parser.ts";
import { optionalVariables } from "@alloco/server/recipes/RecipeRevisions.ts";
import * as Templates from "@alloco/server/storage/Templates.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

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
  const run = (script: string, env: Readonly<Record<string, string>> = {}) => {
    const ran = NodeChildProcess.spawnSync("sh", ["-eu", "-c", script], {
      cwd: `${root}/data`,
      env: {
        // oxlint-disable-next-line effecttsgo/process-env -- the shell finds tar where this host keeps it
        PATH: `${root}/bin:${NodeProcess.env["PATH"]}`,
        ALLOCO_SCRATCH: `${root}/data/.alloco`,
        TMPDIR: `${root}/data/.alloco/tmp`,
        ...env,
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
  it("swaps Terraria's server in whole, and keeps the worlds", () => {
    const at = volume();
    try {
      /**
       * A server zip as `unzip` gives it here: the file names a tree, whose Linux folders it copies
       * out when asked for only those, as unzip's 11 says none matched; a `.cut` beside the tree
       * makes it stop half way, as a disk filling up does.
       */
      const release = (version: string, { linux = true, cut = false } = {}) => {
        const tree = `${at.root}/release-${version}`;
        NodeFS.mkdirSync(`${tree}/1462/Windows`, { recursive: true });
        NodeFS.writeFileSync(`${tree}/1462/Windows/TerrariaServer.exe`, version);
        if (linux) {
          NodeFS.mkdirSync(`${tree}/1462/Linux`, { recursive: true });
          NodeFS.writeFileSync(`${tree}/1462/Linux/TerrariaServer.bin.x86_64`, version);
          NodeFS.writeFileSync(`${tree}/1462/Linux/Terraria.dll`, version);
        }
        if (cut) NodeFS.writeFileSync(`${tree}.cut`, "");
        NodeFS.mkdirSync(`${at.root}/data/.alloco/terraria`, { recursive: true });
        NodeFS.writeFileSync(`${at.root}/data/.alloco/terraria/server.zip`, tree);
      };
      at.stand(
        "unzip",
        [
          '[ "$3" = "*/Linux/*" ] || { echo "unzip asked for everything" >&2; exit 3; }',
          'from=$(cat "$2"); out=$5; found=',
          'for dir in "$from"/*/Linux; do',
          '  [ -d "$dir" ] || continue; found=1; at=${dir%/Linux}',
          '  mkdir -p "$out/${at##*/}"; cp -R "$dir" "$out/${at##*/}/"',
          "done",
          '[ ! -e "$from.cut" ] || exit 2',
          '[ -n "$found" ] || exit 11',
          "",
        ].join("\n"),
      );
      const unpack = scriptOf("terraria", "Unpack the server beside the old one, then swap them");
      const serverOf = () => at.read("server/TerrariaServer.bin.x86_64");

      release("v1");
      assert.strictEqual(at.run(unpack).code, 0);
      assert.strictEqual(serverOf(), "v1");
      NodeFS.accessSync(`${at.root}/data/server/TerrariaServer.bin.x86_64`, NodeFS.constants.X_OK);
      at.write("worlds/world.wld", "my world");

      // Run again, as a retry after its own cleanup does: the checked zip is still there.
      const again = at.run(unpack);
      assert.strictEqual(again.code, 0, again.output);
      assert.strictEqual(serverOf(), "v1");

      release("v2", { cut: true });
      assert.notStrictEqual(at.run(unpack).code, 0, "a zip cut short fails the step");
      assert.strictEqual(serverOf(), "v1", "the old server is whole");
      assert.isFalse(
        NodeFS.existsSync(`${at.root}/data/.alloco/terraria/zip/1462/Windows`),
        "only Linux is unpacked",
      );

      release("v3", { linux: false });
      const none = at.run(unpack);
      assert.notStrictEqual(none.code, 0);
      assert.include(none.output, "The download holds no Linux server");
      assert.strictEqual(serverOf(), "v1");

      // A swap cut short, between the two renames: the next run puts the old one back first.
      NodeFS.renameSync(`${at.root}/data/server`, `${at.root}/data/.alloco/terraria/old`);
      release("v4");
      const swapped = at.run(unpack);
      assert.strictEqual(swapped.code, 0, swapped.output);
      assert.strictEqual(serverOf(), "v4");
      assert.strictEqual(at.read("server/Terraria.dll"), "v4", "the new server, whole");
      assert.strictEqual(at.read("worlds/world.wld"), "my world", "the worlds stay");
      assert.deepStrictEqual(
        NodeFS.readdirSync(`${at.root}/data/.alloco/terraria`),
        ["server.zip"],
        "nothing is left beside but the checked zip",
      );

      // Cut while cleaning up: half the old server and half the unpacked zip are left beside.
      NodeFS.mkdirSync(`${at.root}/data/.alloco/terraria/old/half`, { recursive: true });
      NodeFS.mkdirSync(`${at.root}/data/.alloco/terraria/zip/1462/Linux`, { recursive: true });
      const replayed = at.run(unpack);
      assert.strictEqual(replayed.code, 0, replayed.output);
      assert.strictEqual(serverOf(), "v4", "the same server, whole");
      assert.strictEqual(at.read("worlds/world.wld"), "my world");
      assert.deepStrictEqual(NodeFS.readdirSync(`${at.root}/data/.alloco/terraria`), [
        "server.zip",
      ]);
    } finally {
      at.removed();
    }
  });

  it("keeps Terraria's last whole download until a new one checks out", () => {
    const at = volume();
    try {
      const download = scriptOf("terraria", "Download the server");
      /** terraria.org listing `listing`, read by this host's jq, and handing out `content` as its zip. */
      const serving = (listing: string, content: string) =>
        at.stand(
          "curl",
          `out=\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done\nif [ -z "$out" ]; then printf '%s' '${listing}'; else printf '%s' '${content}' > "$out"; fi\n`,
        );
      // The zip's own checksums: this stand-in fails a zip that says so.
      at.stand("unzip", '[ "$(cat "$2")" != broken ]\n');
      at.write(".alloco/terraria/server.zip", "the last whole one");

      serving('["terraria-server-1462.zip"]', "broken");
      assert.notStrictEqual(at.run(download).code, 0, "a broken zip fails the step");
      assert.strictEqual(at.read(".alloco/terraria/server.zip"), "the last whole one");

      serving("<html>maintenance</html>", "whole");
      const listed = at.run(download);
      assert.notStrictEqual(listed.code, 0);
      assert.include(listed.output, "terraria.org lists no server download");
      assert.strictEqual(at.read(".alloco/terraria/server.zip"), "the last whole one");

      // The highest version, wherever it is listed: 1463 is newer than 999 and than 1462.
      serving(
        '["terraria-server-1462.zip","terraria-server-1463.zip","terraria-server-999.zip","x.zip"]',
        "whole",
      );
      const fetched = at.run(download);
      assert.strictEqual(fetched.code, 0, fetched.output);
      assert.include(fetched.output, "downloaded terraria-server-1463.zip");
      assert.strictEqual(at.read(".alloco/terraria/server.zip"), "whole");
    } finally {
      at.removed();
    }
  });

  it("starts Terraria straight from a config in memory, its password verbatim or none", () => {
    const parsed = Parser.parseNew(
      NodeFS.readFileSync(`${BuiltinRecipes.DEFAULT_DIR}/terraria.yaml`, "utf8"),
    );
    if (Result.isFailure(parsed)) return assert.fail(parsed.failure.message);
    const { recipe } = parsed.success;
    // No shell between the node and the server: no argument for a password to turn into an option.
    // Only its command line says where it listens; the node fills in `::` or 0.0.0.0.
    assert.deepStrictEqual(recipe.runtime.cmd, [
      "/data/server/TerrariaServer.bin.x86_64",
      "-config",
      "/config/serverconfig.txt",
      "-ip",
      "{{ALLOCO_BIND_ADDRESS}}",
    ]);
    assert.isUndefined(recipe.runtime.ipv4Only, "IPv6 players reach it, as themselves");
    const [config, ...others] = recipe.managedFiles;
    assert.deepStrictEqual(others, []);
    assert.strictEqual(config?.target, "/config/serverconfig.txt");
    assert.isUndefined(
      RecipeFormat.volumeOf(recipe.volumes, config?.target ?? ""),
      "outside the volume: kept in memory, never on a disk or in a backup",
    );
    const optional = optionalVariables(recipe);
    assert.deepStrictEqual(
      [...optional].sort(),
      ["JOIN_PASSWORD", "SEED"],
      "only the seed and the password may be left unset",
    );

    /** The config as the node renders it for a server with `values`. */
    const rendered = (values: Readonly<Record<string, string>>) =>
      Templates.renderForHost(config?.content ?? "", {
        server: new Map(
          Object.entries(values).map(([name, value]): [string, Templates.TemplateValue] => [
            name,
            name === "JOIN_PASSWORD"
              ? { kind: "secret", value: Redacted.make(value) }
              : { kind: "value", value },
          ]),
        ),
        project: new Map(),
        builtins: {
          organisation: "acme",
          project: "games",
          server: "world",
          domain: null,
          ports: [],
        },
        optional,
      });
    const defaults = { WORLD_SIZE: "2", DIFFICULTY: "0", MAX_PLAYERS: "8" };

    const password = '-secret pass = "q" #x\\y ';
    const locked = Result.getOrThrow(
      rendered({ ...defaults, MAX_PLAYERS: "16", JOIN_PASSWORD: password }),
    );
    const text = Redacted.value(locked.content);
    assert.include(
      text,
      "autocreate=2\ndifficulty=0\nworldname=world\nseed=\n",
      "no seed: a random one",
    );
    assert.include(text, "maxplayers=16\n");
    assert.include(text, `\npassword=${password}\n`, "verbatim, whatever it starts with");
    assert.isTrue(locked.containsSecret, "written readable by the server alone");

    const open = Result.getOrThrow(rendered(defaults));
    assert.include(Redacted.value(open.content), "\npassword=\n", "no password: anyone may join");
    assert.isFalse(open.containsSecret);
    assert.include(
      Redacted.value(Result.getOrThrow(rendered({ ...defaults, SEED: "get fixed boi" })).content),
      "\nseed=get fixed boi\n",
      "a secret seed by its name",
    );

    for (const broken of ["two\nlines", "carriage\rreturn"]) {
      const refused = rendered({ ...defaults, JOIN_PASSWORD: broken });
      assert.isTrue(Result.isFailure(refused), "a second line would add a setting");
      const said = Result.isFailure(refused) ? refused.failure.message : "";
      assert.include(said, "{{JOIN_PASSWORD}}'s value spans lines");
      assert.notInclude(said, broken.slice(0, 3), "the value is not said");
    }
    // A setting cleared since it was given: refused, not an empty line Terraria would ask about.
    assert.isTrue(Result.isFailure(rendered({ WORLD_SIZE: "1", DIFFICULTY: "0" })));
  });

  it("writes Satisfactory's start.sh once, and leaves an edited one alone", () => {
    const at = volume();
    try {
      const game = "server/Engine/Binaries/Linux/FactoryServer-Linux-Shipping";
      at.write(game, '#!/bin/sh\necho "game $*"\n');
      NodeFS.chmodSync(`${at.root}/data/${game}`, EXECUTABLE);
      const write = scriptOf("satisfactory", "Write start.sh once").replaceAll(
        "/data/",
        `${at.root}/data/`,
      );
      assert.strictEqual(at.run(write).code, 0);
      const start = `${at.root}/data/start.sh`;
      assert.strictEqual(
        at.run(start, { ALLOCO_PORT_RELIABLE: "31008" }).output,
        "game FactoryGame -Port=7777 -ReliablePort=8888 -ExternalReliablePort=31008\n",
      );
      const unpublished = at.run(start);
      assert.notStrictEqual(unpublished.code, 0);
      assert.include(unpublished.output, "Publish port 8888");

      at.write("start.sh", "#!/bin/sh\necho mine\n");
      assert.strictEqual(at.run(write).code, 0);
      assert.strictEqual(at.read("start.sh"), "#!/bin/sh\necho mine\n");
    } finally {
      at.removed();
    }
  });

  it("writes Palworld's start.sh once, and leaves an edited one alone", () => {
    const at = volume();
    try {
      const write = scriptOf("palworld", "Write start.sh once").replaceAll(
        "/data/",
        `${at.root}/data/`,
      );
      assert.strictEqual(at.run(write).code, 0);
      assert.match(at.read("start.sh") ?? "", /^#!\/bin\/sh\n/u);

      at.write("start.sh", "#!/bin/sh\necho mine\n");
      assert.strictEqual(at.run(write).code, 0);
      assert.strictEqual(at.read("start.sh"), "#!/bin/sh\necho mine\n");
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
