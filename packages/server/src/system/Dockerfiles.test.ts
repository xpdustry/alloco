import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import { assert, describe, it } from "@effect/vitest";

const REPO = NodeURL.fileURLToPath(new URL("../../../../", import.meta.url));
const read = (path: string) => NodeFS.readFileSync(`${REPO}${path}`, "utf8");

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
});
