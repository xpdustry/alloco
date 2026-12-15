import type { Schemas } from "../api/client.ts";

const consoleMode = {
  label: "Console",
  canType: true,
  shortcut: "Open console",
  expand: "Open full console",
} as const;
const logsMode = {
  label: "Logs",
  canType: false,
  shortcut: "Open logs",
  expand: "Open full logs",
} as const;

/** A runtime answer, including false, takes priority over recipe and kind defaults. */
export const consoleOf = (unit: Schemas["Unit"]) =>
  (unit.runtime.console ?? unit.config?.process?.console ?? unit.kind === "game")
    ? consoleMode
    : logsMode;
