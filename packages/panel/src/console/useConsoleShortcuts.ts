import { useCapabilities } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { paths } from "../navigation/router.ts";
import { consoleOf } from "./interactive.ts";

export interface ConsoleShortcut {
  readonly to: string;
  readonly label: string;
  readonly tooltip: string;
}

/** Keep a blank slot while checking. A failed check still links so the server page can retry. */
export const useConsoleShortcuts = (org: string, units: ReadonlyArray<Schemas["Unit"]>) => {
  const gates = useCapabilities(
    units.map((unit) => ({ action: "console.read", targets: { unit: unit.id } })),
  );
  return {
    visible: gates.some((gate) => gate.state !== "denied"),
    at(index: number): ConsoleShortcut | undefined {
      const gate = gates[index];
      const unit = units[index];
      if (!unit || !gate || gate.state === "checking" || gate.state === "denied") return undefined;
      const mode = consoleOf(unit);
      return {
        to: paths.server(org, unit.id, "console"),
        label: `${mode.label} for ${unit.name}`,
        tooltip: mode.shortcut,
      };
    },
  };
};
