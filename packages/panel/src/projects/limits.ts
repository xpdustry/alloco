const PROCESS_BOUNDS = { min: 1, max: 4096 } as const;

/** The node caps recipe limits at the same maximum as manual configuration. */
export const recipeProcesses = (limit: number) => Math.min(limit, PROCESS_BOUNDS.max);

export const PROCESS_STOPS: ReadonlyArray<number> = [32, 64, 128, 256, 512, 1024, 2048, 4096];

export const processesProblem = (typed: string) => {
  const count = Number(typed);
  return typed.trim() !== "" &&
    Number.isInteger(count) &&
    count >= PROCESS_BOUNDS.min &&
    count <= PROCESS_BOUNDS.max
    ? null
    : `Process limit must be a whole number between ${PROCESS_BOUNDS.min} and ${PROCESS_BOUNDS.max}.`;
};
