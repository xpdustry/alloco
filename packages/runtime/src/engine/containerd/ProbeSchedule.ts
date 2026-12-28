export const tick = (pending: boolean, task: "running" | "paused" | "ended") => {
  if (task !== "running") return task;
  return pending ? "inspect" : "launch";
};

export const inspect = (exit: number | null) => (exit === null ? "kill" : "launch");
