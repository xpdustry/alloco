import type { Verb } from "../api/serverCommands.ts";
import type { IconName } from "../ui/Icons.ts";

export const POWER: Readonly<
  Record<Verb, { readonly label: string; readonly icon: IconName; readonly failure: string }>
> = {
  start: { label: "Start", icon: "play", failure: "Could not start the server" },
  stop: { label: "Stop", icon: "stop", failure: "Could not stop the server" },
  restart: { label: "Restart", icon: "restart", failure: "Could not restart the server" },
  "skip-wait": { label: "Start now", icon: "play", failure: "Could not start the server" },
};
