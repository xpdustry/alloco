import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

import {
  changedFiles,
  checkpoint,
  labShards,
  incremental,
  NODE_CODE,
  PANEL_NODE,
  plan,
  planMerge,
  planPush,
  pullRequest,
  RULES,
  sincePrevious,
} from "./plan-ci.mjs";

await NodeTest.test("docs, panel, CLI and mixed PRs select the union of affected checks", () => {
  NodeAssert.equal(plan(["README.md"]).check_mode, "format");
  const panel = "packages/panel/src/App.ts";
  NodeAssert.equal(plan([panel]).cli, false);
  const mixed = plan([panel, "packages/cli/src/TokenCommands.ts"]);
  NodeAssert.equal(mixed.check_mode, "full");
  NodeAssert.ok(mixed.smoke && mixed.image_alloco && mixed.cli);
  // The CLI has tests that only run as root.
  NodeAssert.ok(mixed.root);
  NodeAssert.equal(plan([panel]).root, false);
  const cliLabs = ["InstallDrill", "Updater", "UpdaterKills", "UpdaterRestarts"].map(
    (name) => `packages/labs/src/containerd/${name}.containerd.test.ts`,
  );
  NodeAssert.deepEqual(mixed.labs, cliLabs);
  NodeAssert.deepEqual(plan(["packages/cli/src/EndpointCommand.ts"]).labs, cliLabs);
  // Commands are made from the contract's endpoints.
  NodeAssert.deepEqual(plan(["packages/contract/src/api/CatalogGroup.ts"]), plan([]));
  NodeAssert.equal(plan(["docker/gateway.Dockerfile"]).labs[0], "*");
  const action = plan(["action.yml", "action/deploy.sh"]);
  NodeAssert.equal(action.check_mode, "full");
  NodeAssert.deepEqual(action.tests, []);
  NodeAssert.ok(!action.cli && !action.smoke && !action.image_alloco);
  const licences = plan(["packages/panel/THIRD_PARTY.md"]);
  NodeAssert.ok(licences.image_alloco && !licences.smoke);
});

const tracked = NodeChildProcess.execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
  .split("\0")
  .filter((file) => file && NodeFS.existsSync(file));

await NodeTest.test("every rule names files that exist, and selects tests that exist", () => {
  for (const [path] of RULES) {
    const first = tracked.filter((file) => RULES.find(([rule]) => rule.test(file))?.[0] === path);
    NodeAssert.ok(first.length, `No file is left for the rule ${String(path)}`);
  }
  for (const path of PANEL_NODE)
    NodeAssert.ok(
      tracked.some((file) => path.test(file)),
      `No file matches ${String(path)}`,
    );
  for (const dir of NODE_CODE)
    NodeAssert.ok(
      tracked.some((file) => file.startsWith(dir)),
      `Nothing is in ${dir}`,
    );
  const filters = new Set(
    tracked.flatMap((file) => {
      const { tests, labs } = plan([file]);
      return [...tests, ...labs];
    }),
  );
  filters.delete("*");
  for (const filter of filters)
    NodeAssert.ok(
      tracked.some((file) =>
        filter.endsWith("/")
          ? file.startsWith(filter) && file.endsWith(".test.ts")
          : file === filter,
      ),
      `${filter} is selected, but does not exist`,
    );
});

await NodeTest.test("unknown, shared, empty and unreadable diffs run the full suite", () => {
  const full = plan([]);
  NodeAssert.equal(full.check_mode, "full");
  NodeAssert.ok(
    full.deep &&
      full.root &&
      full.labs[0] === "*" &&
      full.smoke &&
      full.cli &&
      full.tests[0] === "*" &&
      full.image_alloco &&
      full.image_gateway,
  );
  NodeAssert.deepEqual(plan(changedFiles("missing-commit")), full);
  for (const name of [
    "bun.lock",
    ".github/workflows/ci.yaml",
    "packages/contract/src/index.ts",
    "unexpected",
  ]) {
    NodeAssert.deepEqual(plan(["README.md", name]), full);
  }
});

await NodeTest.test("a PR leaves the browser suite to master unless the panel can see it", () => {
  const server = "packages/server/src/units/UnitReconciler.ts";
  NodeAssert.deepEqual(plan([server]), { ...plan([]), smoke: false });
  NodeAssert.deepEqual(plan([server, "README.md"]), { ...plan([]), smoke: false });
  for (const input of [
    "packages/panel/vite.config.ts",
    "packages/contract/src/index.ts",
    "packages/server/src/api/AccessHandlers.ts",
    "packages/labs/src/ServeFake.ts",
    "packages/labs/src/FakeNode.ts",
    "packages/runtime/src/host/FakeHost.ts",
    ".github/workflows/ci.yaml",
    ".github/actions/install/action.yaml",
    "bun.lock",
  ]) {
    NodeAssert.deepEqual(plan([server, input]), plan([]), input);
  }
  // Server changes that already skip it stay as they were.
  NodeAssert.equal(plan(["packages/server/src/api/Api.test.ts"]).smoke, false);
});

await NodeTest.test("a rename into the panel still tests the removed shared file", (t) => {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "plan-ci-"));
  t.after(() => NodeFS.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    NodeChildProcess.execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.org",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd },
    );
  git("init", "-q");
  NodeFS.writeFileSync(NodePath.join(cwd, "shared.ts"), "export {}");
  git("add", ".");
  git("commit", "-qm", "shared");
  NodeFS.mkdirSync(NodePath.join(cwd, "packages/panel"), { recursive: true });
  git("mv", "shared.ts", "packages/panel/new.ts");
  git("commit", "-qm", "move");
  NodeAssert.deepEqual(plan(changedFiles("HEAD^", cwd)), plan([]));
});

await NodeTest.test("changed test files run directly, including deep and root rows", () => {
  const ordinary = "packages/cli/src/CliRender.test.ts";
  const deep = "packages/server/src/store/Durability.crash.test.ts";
  const panel = [
    "packages/panel/src/account/ActiveSessionsSection.scene.test.ts",
    "packages/panel/src/files/OpenFile.story.test.ts",
    "packages/panel/src/node/NodeScreen.play.test.ts",
  ];
  const selected = plan([ordinary, deep, ...panel]);
  NodeAssert.deepEqual(selected.tests, [ordinary, ...panel, deep]);
  NodeAssert.ok(selected.root && !selected.deep && !selected.cli && !selected.smoke);
  NodeAssert.deepEqual(selected.labs, []);
  const serverOnly = { ...plan([]), smoke: false };
  NodeAssert.deepEqual(
    plan([ordinary], () => false),
    serverOnly,
  );
  NodeAssert.deepEqual(plan(["packages/server/src/system/cli/UpdateCommand.ts"]), serverOnly);
  NodeAssert.deepEqual(plan(["install/install.sh"]), plan([]));
  NodeAssert.deepEqual(plan(["packages/panel/e2e/fleet/flows.spec.ts"]).tests, []);
});

await NodeTest.test(
  "a shared lab helper runs all its consumers and unknown helpers run everything",
  () => {
    const dir = "packages/labs/src/containerd/";
    const snapshots = dir + "Snapshots.containerd.test.ts";
    NodeAssert.deepEqual(plan([snapshots]).labs, [snapshots]);
    for (const helper of ["BuildGit.ts", "VolumeTrees.ts"]) {
      const consumers = NodeFS.readdirSync(dir)
        .filter(
          (file) =>
            file.endsWith(".containerd.test.ts") &&
            NodeFS.readFileSync(dir + file, "utf8").includes(helper),
        )
        .map((file) => dir + file)
        .sort();
      NodeAssert.deepEqual(plan([dir + helper]).labs, consumers);
    }
    for (const helper of ["Lab.ts", "EngineLab.ts", "CheckoutImages.ts", "New.ts"])
      NodeAssert.deepEqual(plan([dir + helper]), { ...plan([]), smoke: false });
  },
);

await NodeTest.test("a partial failure only reuses complete passing suites", () => {
  const all = plan([]);
  const fix = plan(["packages/cli/src/CliRender.test.ts"]);
  const passed = new Set([
    "Browser (1/3)",
    "Browser (2/3)",
    "Browser (3/3)",
    "Browser (fleet)",
    "Browser (webkit)",
    "Browser (firefox)",
    ...labShards.map((shard) => `Labs (${shard})`),
    "Unit tests (1/3)",
    "Unit tests (2/3)",
    "Deep tests",
  ]);
  const retry = incremental(all, fix, passed);
  NodeAssert.deepEqual(retry.tests, ["*"]);
  NodeAssert.deepEqual(retry.labs, []);
  NodeAssert.equal(retry.smoke, false);
  passed.delete("Browser (fleet)");
  NodeAssert.ok(incremental(all, fix, passed).smoke);
  passed.add("Browser (fleet)");
  passed.add("Unit tests (3/3)");
  const next = incremental(all, fix, passed);
  NodeAssert.deepEqual(next.tests, fix.tests);
  NodeAssert.ok(next.root && next.cli && next.image_alloco && next.image_gateway);
  NodeAssert.deepEqual(incremental(all, all, passed), all);
  NodeAssert.deepEqual(incremental(all, fix, new Set()), all);
  const labFix = plan(["packages/labs/src/containerd/VolumeTrees.ts"]);
  NodeAssert.deepEqual(incremental(all, labFix, passed).labs, labFix.labs);
  // Only an entirely green baseline can also retire unaffected builds.
  for (const delta of [fix, labFix, plan(["packages/panel/src/styles.css"]), plan(["shared.ts"])]) {
    NodeAssert.deepEqual(incremental(all, delta, passed, true), delta);
  }
  passed.delete("Labs (1/6)");
  NodeAssert.ok(incremental(all, fix, passed, true).image_alloco);
  NodeAssert.deepEqual(incremental(all, labFix, passed).labs, ["*"]);
});

function testRepo(t) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "plan-pr-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  const cwd = NodePath.join(dir, "checkout");
  const git = (...args) =>
    NodeChildProcess.execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.org",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: dir, encoding: "utf8" },
    ).trim();
  return { dir, cwd, git };
}

await NodeTest.test("a README follow-up reuses the tested CI tree even on a workflow PR", (t) => {
  const { dir, cwd, git } = testRepo(t);
  const ci = ".github/workflows/ci.yaml";
  git("init", "-q");
  NodeFS.mkdirSync(NodePath.join(dir, ".github/workflows"), { recursive: true });
  const commit = (file, contents) => {
    NodeFS.writeFileSync(NodePath.join(dir, file), contents);
    git("add", file);
    git("commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  const base = commit("README.md", "old");
  commit(ci, "name: CI");
  const before = commit("README.md", "instructions");
  commit("README.md", "old");
  git("clone", "-q", "--depth=1", NodeURL.pathToFileURL(dir).href, cwd);
  const files = changedFiles(base, dir);
  NodeAssert.deepEqual(files, [ci]);
  const passed = new Set([
    "Unit tests (1/3)",
    "Unit tests (2/3)",
    "Unit tests (3/3)",
    "Deep tests",
    "Browser (1/3)",
    "Browser (2/3)",
    "Browser (3/3)",
    "Browser (fleet)",
    "Browser (webkit)",
    "Browser (firefox)",
    ...labShards.map((shard) => `Labs (${shard})`),
  ]);
  const previous = { before, passed, green: true };
  const planned = (lookup) => planPush(files, lookup, cwd).selected;
  NodeAssert.deepEqual(
    planned(() => previous),
    plan(["README.md"]),
  );
  NodeAssert.deepEqual(
    planned(() => undefined),
    plan([]),
  );
  NodeAssert.equal(planned(() => ({ ...previous, green: false })).check_mode, "full");

  // A server test needs the root inventory, but no builds from the unchanged tree.
  const test = "packages/server/src/app/Example.test.ts";
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, test)), { recursive: true });
  commit(test, "test()");
  git("-C", cwd, "fetch", "-q", "--depth=1", "origin", "HEAD");
  git("-C", cwd, "checkout", "-q", "--detach", "FETCH_HEAD");
  const next = planPush(changedFiles(base, dir), () => previous, cwd).selected;
  NodeAssert.deepEqual(next, {
    ...plan(["README.md"]),
    check_mode: "full",
    tests: [test],
    root: true,
  });
  NodeAssert.ok(
    planPush(changedFiles(base, dir), () => ({ ...previous, green: false }), cwd).selected.cli,
  );

  // Server code since the tested tree reruns everything but the browser suite.
  const source = "packages/server/src/units/Example.ts";
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, source)), { recursive: true });
  commit(source, "export {}");
  git("-C", cwd, "fetch", "-q", "--depth=1", "origin", "HEAD");
  git("-C", cwd, "checkout", "-q", "--detach", "FETCH_HEAD");
  NodeAssert.deepEqual(planPush(changedFiles(base, dir), () => previous, cwd).selected, {
    ...plan([]),
    smoke: false,
  });

  // A change to the workflow itself invalidates even a complete green run.
  commit(ci, "name: Different");
  git("-C", cwd, "fetch", "-q", "--depth=1", "origin", "HEAD");
  git("-C", cwd, "checkout", "-q", "--detach", "FETCH_HEAD");
  NodeAssert.deepEqual(
    planned(() => previous),
    plan([]),
  );
});

await NodeTest.test(
  "a depth-two stack uses the actual merge parent and verifies the previous tree",
  (t) => {
    const { dir, cwd, git } = testRepo(t);
    git("init", "-q", "-b", "base");
    git("commit", "-qm", "event base", "--allow-empty");
    git("commit", "-qm", "stack parent", "--allow-empty");
    const base = git("rev-parse", "HEAD");
    git("switch", "-qc", "feature");
    NodeFS.writeFileSync(NodePath.join(dir, "README.md"), "Hello");
    git("add", "README.md");
    git("commit", "-qm", "docs");
    const head = git("rev-parse", "HEAD");
    git("switch", "-q", "base");
    git("merge", "--no-ff", "-qm", "PR", head);
    git("clone", "-q", "--depth=2", NodeURL.pathToFileURL(dir).href, cwd);
    NodeAssert.deepEqual(pullRequest(head, cwd), { base });
    NodeAssert.equal(checkpoint(cwd), git("rev-parse", "HEAD"));
    NodeAssert.deepEqual(pullRequest(base, cwd), {});
    NodeAssert.deepEqual(changedFiles(base, cwd), ["README.md"]);
    const passed = new Set(labShards.map((shard) => `Labs (${shard})`));
    NodeAssert.deepEqual(sincePrevious(plan([]), { before: head, passed }, cwd).labs, []);
    NodeAssert.deepEqual(sincePrevious(plan([]), { before: "missing", passed }, cwd), plan([]));
    git("switch", "-qc", "other", base);
    NodeFS.writeFileSync(NodePath.join(dir, "shared.ts"), "export {}");
    git("add", "shared.ts");
    git("commit", "-qm", "new base");
    git("merge", "--no-ff", "-qm", "PR", head);
    const merge = git("rev-parse", "HEAD");
    git("-C", cwd, "fetch", "-q", "--depth=2", "origin", "other");
    git("-C", cwd, "checkout", "-q", "--detach", "FETCH_HEAD");
    NodeAssert.deepEqual(sincePrevious(plan([]), { before: head, passed }, cwd), plan([]));
    // The base moved under the PR. Its merge, not its head, is the tested tree.
    NodeAssert.equal(checkpoint(cwd), merge);
    NodeAssert.deepEqual(sincePrevious(plan([]), { before: merge, passed }, cwd).labs, []);
  },
);

await NodeTest.test("a squash merge reruns only what changed since the PR's tested merge", (t) => {
  const { dir, cwd, git } = testRepo(t);
  git("init", "-q", "-b", "master");
  const commit = (file, contents) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, file), contents);
    git("add", file);
    git("commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  const base = commit("shared.ts", "export {}");
  git("switch", "-qc", "feature");
  const head = commit("shared.ts", "export const changed = true");
  git("switch", "-q", "master");
  git("merge", "--no-ff", "-qm", "Merge", head);
  const tested = git("rev-parse", "HEAD");
  const all = new Set([
    "Unit tests (1/3)",
    "Unit tests (2/3)",
    "Unit tests (3/3)",
    "Deep tests",
    "Browser (1/3)",
    "Browser (2/3)",
    "Browser (3/3)",
    "Browser (fleet)",
    "Browser (webkit)",
    "Browser (firefox)",
    ...labShards.map((shard) => `Labs (${shard})`),
  ]);
  const previous = { before: tested, passed: all, green: true, url: "run", pr: 7 };
  // Land the PR as a squash on a given master, then plan in a shallow checkout.
  const squash = (parent, ...changes) => {
    git("-c", "advice.detachedHead=false", "checkout", "-q", "--detach", parent);
    git("checkout", "-q", head, "--", "shared.ts");
    for (const [file, contents] of changes) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, file)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, file), contents);
      git("add", file);
    }
    git("commit", "-qm", "Squash");
    const sha = git("rev-parse", "HEAD");
    NodeFS.rmSync(cwd, { recursive: true, force: true });
    git(
      "clone",
      "-q",
      "--no-checkout",
      "--depth=1",
      "--no-local",
      NodeURL.pathToFileURL(dir).href,
      cwd,
    );
    git("-C", cwd, "checkout", "-q", "--detach", sha);
    return sha;
  };
  const merge = (lookup) => planMerge(lookup, cwd).selected;

  // Master did not move: the exact green tree needs nothing but formatting.
  squash(base);
  const nothing = merge(() => previous);
  NodeAssert.equal(nothing.check_mode, "format");
  NodeAssert.ok(
    Object.entries(nothing).every(([key, value]) =>
      key === "check_mode" ? true : Array.isArray(value) ? !value.length : value === false,
    ),
    JSON.stringify(nothing),
  );

  // No evidence, a partial or failed run, or an unreachable merge: everything.
  NodeAssert.deepEqual(
    merge(() => undefined),
    plan([]),
  );
  NodeAssert.deepEqual(
    merge(() => ({ ...previous, before: "f".repeat(40) })),
    plan([]),
  );
  const partial = merge(() => ({ ...previous, passed: new Set(["Deep tests"]) }));
  NodeAssert.deepEqual(partial, plan([]));
  const labsOnly = new Set(labShards.map((shard) => `Labs (${shard})`));
  NodeAssert.deepEqual(
    merge(() => ({ ...previous, passed: labsOnly })),
    { ...plan([]), labs: [] },
  );

  // Master moved: test only what landed in between.
  const panel = "packages/panel/src/App.ts";
  squash(base, [panel, "export {}"]);
  NodeAssert.deepEqual(
    merge(() => previous),
    plan([panel]),
  );
  // A test that landed in between runs directly, and a workflow change runs everything.
  const test = "packages/server/src/app/Example.test.ts";
  squash(base, [test, "test()"]);
  NodeAssert.deepEqual(merge(() => previous).tests, [test]);
  squash(base, [".github/workflows/ci.yaml", "name: CI"]);
  NodeAssert.deepEqual(
    merge(() => previous),
    plan([]),
  );
});

await NodeTest.test(
  "CLI and panel filters cover every test Vitest finds through imports",
  { timeout: 30_000 },
  async () => {
    const { createVitest } = await import("vitest/node");
    const ctx = await createVitest("test", { watch: false });
    try {
      const groups = [["packages/panel/src"]];
      // Vitest only collects the server project on Linux.
      if (NodeOS.platform() === "linux") groups.push(["packages/cli/src"]);
      for (const dirs of groups) {
        const files = NodeChildProcess.execFileSync("git", ["ls-files", "-z", ...dirs], {
          encoding: "utf8",
        })
          .split("\0")
          .filter((file) => file && !file.includes(".test."));
        const filters = plan(files).tests;
        NodeAssert.ok(!filters.includes("*"));
        ctx.config.related = files.map((file) => NodePath.resolve(file));
        const specs = await ctx.getRelevantTestSpecifications();
        NodeAssert.ok(specs.length);
        for (const spec of specs) {
          const path = NodePath.relative(".", spec.moduleId);
          NodeAssert.ok(
            filters.some((filter) => path.includes(filter)),
            "Missing from selection: " + path,
          );
        }
      }
    } finally {
      await ctx.close();
    }
  },
);

await NodeTest.test("individually selected tests cannot double as imported helpers", () => {
  const sources = NodeChildProcess.execFileSync("git", ["ls-files", "-z", "packages", "oxlint"], {
    encoding: "utf8",
  });
  for (const file of sources.split("\0").filter((file) => file.endsWith(".ts"))) {
    const imported =
      /\b(?:from\s+|import\s*\(?\s*|require\s*\(\s*)["'][^"'\n]+\.test(?:\.ts)?["']/u.exec(
        NodeFS.readFileSync(file, "utf8"),
      );
    NodeAssert.equal(imported, null, file + " imports a test. Move shared setup into a helper.");
  }
});
