import { useQuery } from "@tanstack/react-query";

import type { Schemas } from "../api/client.ts";
import { operationQuery } from "../api/operations.ts";
import { BUILD_STATES, STAGE_WORDS, stageOf } from "./buildView.ts";

/**
 * The step a running build is on, from its operation. Only this word reads it, picking the word
 * out of each answer, so a new answer re-renders nothing else and the same word nothing at all.
 */
function RunningStage({ operationId }: { readonly operationId: string }) {
  const stage = useQuery({
    ...operationQuery(operationId),
    select: (data) => stageOf(data.operation.steps),
  });
  return <span data-slot="build-stage">{stage.data ?? BUILD_STATES.running.label}</span>;
}

/**
 * A build's state in a word; a running one says which step it is on. `steady` keeps the room of the
 * widest step word, centred, for a badge that must not change size as steps pass.
 */
export function BuildStateWord({
  build,
  steady = false,
}: {
  readonly build: Pick<Schemas["Build"], "state" | "operationId">;
  readonly steady?: boolean;
}) {
  if (build.state !== "running") return BUILD_STATES[build.state].label;
  if (!steady) return <RunningStage operationId={build.operationId} />;
  return (
    <span className="inline-grid justify-items-center">
      {STAGE_WORDS.map((word) => (
        <span key={word} aria-hidden className="invisible col-start-1 row-start-1 select-none">
          {word}
        </span>
      ))}
      <span className="col-start-1 row-start-1">
        <RunningStage operationId={build.operationId} />
      </span>
    </span>
  );
}
