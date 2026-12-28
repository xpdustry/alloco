import { assert, it } from "@effect/vitest";

import { resumeDirection } from "./UpdateRecord.ts";

it.each([
  { boots: "candidate", accepted: false, back: false, expected: "candidate" },
  { boots: "candidate", accepted: false, back: true, expected: "previous" },
  { boots: "candidate", accepted: true, back: false, expected: "accepted" },
  { boots: "candidate", accepted: true, back: true, expected: "accepted" },
  { boots: "previous", accepted: false, back: false, expected: "previous" },
  { boots: "previous", accepted: false, back: true, expected: "previous" },
] as const)(
  "resumes $boots with accepted=$accepted and back=$back as $expected",
  ({ boots, accepted, back, expected }) => {
    assert.strictEqual(resumeDirection(boots, accepted, back), expected);
  },
);
