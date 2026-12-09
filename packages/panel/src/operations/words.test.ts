import { OperationSteps } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import { stepLabel } from "./words.ts";

const ALL_STEPS: ReadonlyArray<OperationSteps.Tag> = [
  ...Object.values(OperationSteps.UNIT),
  ...Object.values(OperationSteps.RECIPE),
  ...Object.values(OperationSteps.BACKUP),
  ...Object.values(OperationSteps.VOLUME),
  ...Object.values(OperationSteps.BUILD),
];

describe("stepLabel", () => {
  it("gives every canonical operation step a non-empty label", () => {
    for (const tag of ALL_STEPS) {
      expect(stepLabel(tag).trim()).not.toBe("");
    }
  });

  it("reads an unknown tag from its words instead of hiding it", () => {
    expect(stepLabel("lifecycle.backup.copy")).toBe("Copy the volume into an archive");
    expect(stepLabel("storage.volume.defragment")).toBe("Storage volume defragment");
  });
});
