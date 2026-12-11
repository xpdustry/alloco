import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import { BUILDER_IMAGE, VERSION } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const REPO = NodeURL.fileURLToPath(new URL("../../../../", import.meta.url));
const read = (path: string) => NodeFS.readFileSync(`${REPO}${path}`, "utf8");
const PackageJson = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.optionalKey(Schema.String),
    packageManager: Schema.optionalKey(Schema.String),
  }),
);
const decodePackage = Schema.decodeEffect(PackageJson);
const readJson = (path: string) => Effect.orDie(decodePackage(read(path)));

const ignoreEntries = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));

const normalizeIgnore = (entry: string) =>
  entry
    .replace(/^!\*\*\//u, "!")
    .replace(/^\*\*\//u, "")
    .replace(/\/$/u, "");

/** Every image a build starts from: `FROM` lines, `ARG` defaults they name, and the frontend. */
const basesOf = (dockerfile: string) => {
  const args = new Map(
    [...dockerfile.matchAll(/^ARG (\w+)=(\S+)$/gmu)].map((match) => [match[1], match[2]]),
  );
  const stages = new Set([...dockerfile.matchAll(/^FROM \S+ AS (\S+)$/gmu)].map((m) => m[1]));
  const froms = [...dockerfile.matchAll(/^FROM (\S+)/gmu)]
    .map((match) => match[1] ?? "")
    .map((ref) => ref.replace(/^\$\{(\w+)\}$/u, (_, name: string) => args.get(name) ?? ref))
    .filter((ref) => !stages.has(ref));
  const syntax = /^# syntax=(\S+)$/mu.exec(dockerfile)?.[1];
  return [...froms, ...(syntax === undefined ? [] : [syntax])];
};

describe("images", () => {
  it("start from bases pinned by digest, so a rebuild starts from the same bytes", () => {
    for (const name of ["alloco", "gateway"]) {
      const bases = basesOf(read(`docker/${name}.Dockerfile`));
      assert.isNotEmpty(bases, name);
      for (const base of bases) assert.match(base, /@sha256:[0-9a-f]{64}$/u, `${name}: ${base}`);
    }
  });

  it("install apt packages from a dated Debian snapshot, not the archive as of the build", () => {
    const alloco = read("docker/alloco.Dockerfile");
    assert.match(alloco, /^ARG DEBIAN_SNAPSHOT=\d{8}T\d{6}Z$/mu);
    const install = /^RUN set -eux;[\s\S]*?apt-get install[^\n]*/mu.exec(alloco)?.[0] ?? "";
    assert.include(install, "snapshot.debian.org/archive/");
    assert.include(install, "${DEBIAN_SNAPSHOT}");
    assert.notMatch(install.split("apt-get")[0] ?? "", /deb\.debian\.org\/debian\s/u);
  });

  it("call a node healthy only when it is ready, as the updater and installer do", () => {
    const alloco = read("docker/alloco.Dockerfile");
    const healthcheck = /^HEALTHCHECK[\s\S]*?\n(?!\s)/mu.exec(alloco)?.[0] ?? "";
    assert.include(healthcheck, "/v1/readyz");
    assert.notInclude(healthcheck, "/v1/healthz");
  });

  it.effect(
    "keep workspace package versions, pnpm versions, and BUILDER_IMAGE in sync with their single source of truth",
    () =>
      Effect.gen(function* () {
        for (const file of [
          "package.json",
          "packages/contract/package.json",
          "packages/server/package.json",
          "packages/panel/package.json",
        ]) {
          const found = yield* readJson(file);
          assert.strictEqual(found.version, VERSION, `${file} version matches Version.ts`);
        }
        const rootPkg = yield* readJson("package.json");
        const pnpmMatch = /^pnpm@(.+)$/u.exec(rootPkg.packageManager ?? "");
        assert.isNotNull(pnpmMatch, "root packageManager names pnpm@<version>");
        for (const dockerfile of ["docker/alloco.Dockerfile", "docker/test.Dockerfile"]) {
          const arg = /^ARG PNPM_VERSION=(\S+)$/mu.exec(read(dockerfile))?.[1];
          assert.strictEqual(
            arg,
            pnpmMatch?.[1],
            `${dockerfile} PNPM_VERSION matches packageManager`,
          );
        }
        assert.match(BUILDER_IMAGE, /^moby\/buildkit:.+-rootless$/u);
        const alloco = read("docker/alloco.Dockerfile");
        assert.include(alloco, 'org.opencontainers.image.version="${ALLOCO_VERSION}"');
        assert.include(alloco, "/app/packages/contract/src/Version.ts");
        const releaseYaml = read(".github/workflows/release.yaml");
        assert.include(releaseYaml, "packages/contract/src/Version.ts");
        assert.include(releaseYaml, "packages/server/src/app/PrintVersion.ts");
        assert.notInclude(releaseYaml, BUILDER_IMAGE);
      }),
  );

  it("keep .dockerignore synced with .gitignore at the top", () => {
    const git = ignoreEntries(read(".gitignore")).map(normalizeIgnore);
    const docker = ignoreEntries(read(".dockerignore")).map(normalizeIgnore);
    assert.deepStrictEqual(docker.slice(0, git.length), git);
  });
});
