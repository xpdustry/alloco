import { Timer } from "lucide-react";

import type { Schemas } from "../api/client.ts";
import { formatDuration, useNow } from "../ui/Time.tsx";

type Build = Schemas["Build"];

/** The shared clock ticks every 15 seconds and may still predate a new build. */
export function BuildDuration({ build }: { readonly build: Build }) {
  const now = useNow();
  const until = build.finishedAt === null ? now : Date.parse(build.finishedAt);
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap tabular-nums">
      <Timer className="size-3.5" aria-hidden />
      <span className="sr-only">Duration </span>
      {build.finishedAt === null && until - Date.parse(build.createdAt) < 15000
        ? "<15 s"
        : formatDuration(build.createdAt, until)}
    </span>
  );
}
