import * as Schema from "effect/Schema";

export const Mode = Schema.Literals(["start", "restart", "resume"]);
type Observation = "current" | "running" | "stopped" | "unchecked";

export const plan = (mode: typeof Mode.Type, before: Observation | "unwanted") => {
  switch (mode) {
    case "start":
      return true;
    case "restart":
      return before === "running";
    case "resume":
      return before !== "unwanted" && before !== "current";
  }
};

export const action = (owed: boolean, mode: typeof Mode.Type, now: Observation) => {
  if (!owed || (mode === "resume" && now === "current")) return "skip";
  return mode !== "start" && now === "running" ? "restart" : "start";
};
