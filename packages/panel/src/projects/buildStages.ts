import { OperationSteps, type Runtime } from "@alloco/contract";

const QUEUED = "Queued";
const BUILDING = "Building";

const STAGES: Readonly<Record<string, string>> = {
  [OperationSteps.BUILD.turn]: QUEUED,
  [OperationSteps.BUILD.prepare]: "Preparing",
  [OperationSteps.BUILD.fetch]: "Fetching",
  [OperationSteps.BUILD.build]: BUILDING,
  [OperationSteps.BUILD.cleanup]: "Finishing",
};

/** Every word a running build can show, so that the widest keeps its room while they change. */
export const STAGE_WORDS: ReadonlyArray<string> = Object.values(STAGES);

const UNFINISHED: ReadonlySet<Runtime.OperationStep["state"]> = new Set([
  "waiting",
  "running",
  "needs_attention",
]);

export const stageOf = (
  steps: ReadonlyArray<Pick<Runtime.OperationStep, "tag" | "state">> | undefined,
) => {
  if (steps === undefined || steps.length === 0) return BUILDING;
  if (steps.some(({ state }) => state === "failed" || state === "cancelled")) return "Finishing";
  if (steps.every(({ state }) => state === "waiting")) return QUEUED;
  const step = steps.find(({ state }) => UNFINISHED.has(state));
  return step === undefined ? "Finishing" : (STAGES[step.tag] ?? BUILDING);
};
