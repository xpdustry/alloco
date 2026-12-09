import * as NodeFS from "node:fs";

import { describe, expect, it } from "vitest";

import { labelledSteps, stepLabel } from "./words.ts";

const SERVER = new URL("../../../server/src/", import.meta.url);

/** Every `…STEPS = { name: "tag", … } as const` table the node registers step handlers from. */
const serverStepTags = () => {
  const files = NodeFS.readdirSync(SERVER, { recursive: true, encoding: "utf8" }).filter(
    (file) => file.endsWith(".ts") && !file.endsWith(".test.ts"),
  );
  return files.flatMap((file) => {
    const source = NodeFS.readFileSync(new URL(file, SERVER), "utf8");
    const tables = source.matchAll(/^(?:export )?const \w*STEPS = \{(?<body>[^}]*)\} as const;/gmu);
    return [...tables].flatMap((table) =>
      [...(table.groups?.["body"] ?? "").matchAll(/"(?<tag>[\w.]+)"/gu)].map(
        (found) => found.groups?.["tag"] ?? "",
      ),
    );
  });
};

describe("stepLabel", () => {
  it("words every step the node runs, and no step it does not", () => {
    const tags = serverStepTags();
    expect(tags.length).toBeGreaterThan(20);
    expect([...labelledSteps].sort()).toEqual([...tags].sort());
  });

  it("reads an unknown tag from its words instead of hiding it", () => {
    expect(stepLabel("lifecycle.backup.copy")).toBe("Copy the volume into an archive");
    expect(stepLabel("storage.volume.defragment")).toBe("Storage volume defragment");
  });
});
