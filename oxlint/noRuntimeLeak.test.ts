import { describe } from "vitest";

import { noRuntimeLeak } from "./noRuntimeLeak.ts";
import { ruleHarness } from "./ruleHarness.ts";

const outside = ruleHarness(noRuntimeLeak, {
  filename: "packages/server/src/units/UnitSteps.ts",
});

describe("alloco/no-runtime-leak", () => {
  outside.valid(
    "allows the neutral engine modules and the engine's layer",
    'import * as Engine from "@alloco/runtime/engine/Engine.ts";\nimport type { ContainerCreateSpec } from "#engine/EngineTypes.ts";\nimport * as LiveEngine from "@alloco/runtime/engine/LiveEngine.ts";',
  );

  outside.invalid(
    "reports importing a containerd module by package or relative path",
    'import * as Grpc from "@alloco/runtime/engine/containerd/Grpc.ts";\nimport type { Spec } from "../../../runtime/src/engine/containerd/OciSpec.ts";',
    [/part of the containerd engine/u, /part of the containerd engine/u],
  );

  outside.invalid(
    "reports re-exporting and dynamically importing one",
    'export * from "#engine/containerd/Oci.ts";\nexport { make } from "#engine/containerd/Oci.ts";\nconst oci = await import("#engine/containerd/Oci.ts");\ntype O = typeof import("#engine/containerd/Oci.ts");',
    4,
  );

  for (const filename of [
    "packages/runtime/src/engine/LiveEngine.ts",
    "packages/labs/src/containerd/Lab.ts",
  ]) {
    ruleHarness(noRuntimeLeak, { filename }).valid(
      `allows ${filename}`,
      'import * as Grpc from "@alloco/runtime/engine/containerd/Grpc.ts";',
    );
  }
});
