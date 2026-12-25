import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import { HttpApiClientError } from "effect/http-api";
import { Story } from "effect/ui/testing";

import { DeleteUnit, PowerUnit, RenameUnit } from "../api/serverCommands.ts";
import { unitWith } from "../api/TestUnits.ts";
import { LeavePlace } from "../navigation/Navigation.ts";
import type { Problem } from "../ui/problem.ts";
import { ServerMessage, ServerPageNoDeps } from "./ServerPage.ts";

const { id, projectId, name, revision } = unitWith();
const unit = { id, projectId, name, revision };
const accepted = { operationId: Ids.OperationId.make("op_3rjwbb") };
const refused: Problem = { title: "Conflict", detail: null, requestId: null, status: 409 };

const unreachable = HttpApiClientError.HttpApiClientError.make({ kind: "TransportError" });

describe("ServerPage", () => {
  it("settles every action on its own and says how each edit went", () => {
    const { closed } = Story.explore(
      ServerPageNoDeps,
      { unitId: unit.id, tab: "overview", search: "" },
      {
        messages: [
          ServerMessage.ClickedPower({ verb: "restart", unit }),
          ServerMessage.ClickedPower({ verb: "stop", unit }),
          ServerMessage.AskedFor({ asking: "rename" }),
          ServerMessage.AskedFor({ asking: "delete" }),
          ServerMessage.SubmittedName({ name: "creative", unit }),
          ServerMessage.ConfirmedDelete({ unit }),
          ServerMessage.ClosedDialog(),
        ],
        commands: [
          [PowerUnit, { success: [undefined], error: [refused] }],
          [
            RenameUnit,
            { success: [{ unit: unitWith(), operationId: null }], error: [unreachable] },
          ],
          [LeavePlace, {}],
          [DeleteUnit, { success: [accepted], error: [unreachable] }],
        ],
        transition: ({ before, message, after }) => {
          if (message._tag === "SettledPower" || message._tag === "FailedPower") {
            assert.deepStrictEqual(after, { ...before, power: null }, "power leaves dialogs alone");
          }
          if (message._tag === "FailedEdit" && before.asking !== message.edit) {
            assert.deepStrictEqual(after, { ...before, edit: null }, "a late failure is a toast");
          }
          if (message._tag === "SucceededRename" && before.asking !== "rename") {
            assert.deepStrictEqual(after, { ...before, edit: null }, "a late rename is quiet");
          }
        },
        invariant: ({ model: { asking, edit, power, problem }, pending }) => {
          const lanes = [power, edit].filter((lane) => lane !== null);
          assert.strictEqual(pending.length, lanes.length, "a lane runs one command");
          if (problem !== null) assert.isNotNull(asking, "a problem has a dialog");
        },
        depth: 12,
      },
    );
    assert.isTrue(closed);
  });
});
