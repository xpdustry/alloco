import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { defineRule } from "@oxlint/plugins";
import { describe, expect, it } from "vitest";

import { ALLOWED, noRuntimeLeak, noRuntimeLeakAllowing, sourcePathOf } from "./noRuntimeLeak.ts";
import { ruleHarness } from "./ruleHarness.ts";

/** Lower it as files leave ALLOWED; it never goes up. */
const ALLOWED_SIZE = 61;

const outside = ruleHarness(noRuntimeLeak, {
  filename: "packages/server/src/lifecycle/Lifecycle.ts",
});
const inside = ruleHarness(noRuntimeLeak, { filename: "packages/server/src/engine/FakeEngine.ts" });

describe("alloco/no-runtime-leak", () => {
  outside.valid(
    "allows the neutral engine modules",
    'import * as Engine from "#engine/Engine.ts";\nimport type { ContainerCreateSpec } from "#engine/Objects.ts";',
  );

  outside.valid(
    "allows Hardening's neutral exports",
    'import { specHash, createRefusal } from "#engine/Hardening.ts";',
  );

  outside.valid(
    "allows a same-named type from outside the engine",
    'import type { CreateBody } from "#worker/Requests.ts";\ntype A = Requests.CreateBody;',
  );

  outside.valid(
    "allows lower-case names and identifiers that mention docker",
    "const dockerConfig = { hostConfig: spec.hostConfig, tmpfs: inspect.hostConfig.tmpfs };",
  );

  outside.invalid(
    "reports importing Live through the package alias",
    'import * as Live from "#engine/Live.ts";',
    [/speaks Docker's API/u],
  );

  outside.invalid(
    "reports importing SelfContainers through a relative path",
    'import { SelfContainers } from "../engine/SelfContainers.ts";',
  );

  outside.invalid(
    "reports re-exporting and dynamically importing Wire",
    'export * from "#engine/Wire.ts";\nconst wire = await import("#engine/Wire.ts");\ntype W = typeof import("#engine/Wire.ts");',
    3,
  );

  outside.invalid(
    "reports Docker's body types by name or through a namespace",
    'import type { CreateBody } from "#engine/Hardening.ts";\nimport type * as Hardening from "#engine/Hardening.ts";\ntype R = Hardening.ResourcesBody;',
    [/CreateBody is Docker's request body/u, /ResourcesBody is Docker's request body/u],
  );

  outside.invalid(
    "reports Docker's body types re-exported or named through an inline import",
    'export type { CreateBody as Body } from "#engine/Hardening.ts";\ntype R = import("#engine/Hardening.ts").ResourcesBody;',
    [/CreateBody is Docker's request body/u, /ResourcesBody is Docker's request body/u],
  );

  outside.valid(
    "allows re-exporting and inline-importing the neutral engine types",
    'export type { NodeContext } from "#engine/Hardening.ts";\ntype S = import("#engine/Objects.ts").ContainerCreateSpec;',
  );

  outside.invalid(
    "reports reading a wire field",
    "expect(created[0]?.body.HostConfig.CapAdd).toEqual([]);",
    [/HostConfig is a Docker Engine API field/u, /CapAdd/u],
  );

  outside.invalid(
    "reports wire fields as object keys, quoted keys, computed strings and interface members",
    'const body = { Tmpfs: {}, "ShmSize": 1 };\nconst limit = host["PidsLimit"];\ninterface Spec { readonly OpenStdin: boolean }',
    4,
  );

  outside.invalid("reports wire fields when destructured", "const { HostConfig } = body;");

  inside.valid(
    "allows the engine to speak Docker",
    'import * as Live from "./Live.ts";\nconst limits = (host: Hardening.HostConfigBody) => host.CpuQuota;',
  );

  ruleHarness(noRuntimeLeak, { filename: "packages/server/src/app/Boot.ts" }).valid(
    "allows a listed file",
    'import { SelfContainers } from "#engine/SelfContainers.ts";',
  );

  it("only ever shortens the list", () => {
    expect(
      ALLOWED.length,
      `ALLOWED holds ${ALLOWED_SIZE} files and only goes down: take a file off when it stops leaking and lower ALLOWED_SIZE with it, never add one`,
    ).toBe(ALLOWED_SIZE);
  });

  it("lists each file once, in order", () => {
    expect(ALLOWED).toEqual([...new Set(ALLOWED)].toSorted());
  });

  it("reads paths the way the allow-list spells them", () => {
    expect(sourcePathOf("/repo/packages/server/src/app/Boot.ts")).toBe("app/Boot.ts");
    expect(sourcePathOf("C:\\repo\\packages\\server\\src\\app\\Boot.ts")).toBe("app/Boot.ts");
  });
});

const unlisted = noRuntimeLeakAllowing(new Set());

/**
 * Reports once when the unlisted rule finds anything in a file, so a listed file that no longer
 * leaks fails here and must leave the allow-list.
 */
const leaks = defineRule({
  meta: { type: "problem", docs: { description: "The file still leaks Docker's API." } },
  create: (context) => {
    let found = 0;
    // The context's own `report` cannot be replaced, so count through an object that inherits the rest.
    const counting: typeof context = Object.create(context, {
      report: { value: () => (found += 1) },
    });
    return {
      ...unlisted.create?.(counting),
      "Program:exit"(node) {
        if (found > 0) context.report({ node, message: "still leaks" });
      },
    };
  },
});

const root = NodePath.resolve(import.meta.dirname, "../packages/server/src");

describe("alloco/no-runtime-leak allow-list only shrinks", () => {
  for (const path of ALLOWED) {
    ruleHarness(leaks, { filename: `packages/server/src/${path}` }).invalid(
      `${path} still leaks, or it must leave ALLOWED`,
      NodeFS.readFileSync(NodePath.join(root, path), "utf8"),
      [/still leaks/u],
    );
  }
});
