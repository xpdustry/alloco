import type { Schemas } from "../api/client.ts";
import { stripAnsi } from "../console/ansi.ts";
import type { BadgeTone } from "../ui/Badge.tsx";

type UnitRun = Schemas["UnitRun"];
type RunCause = Schemas["RunCause"];
type RunLogs = Schemas["RunLogs"];

export interface RunDescription {
  readonly label: string;
  readonly detail: string | null;
  readonly tone: BadgeTone;
}

const exitDetail = (exitCode: number | null, restarted: boolean): string | null => {
  const parts: Array<string> = [];
  if (exitCode !== null) parts.push(`Exit code ${exitCode}`);
  if (restarted) parts.push("restarted by alloco");
  if (parts.length === 0) return null;
  const text = parts.join(", ");
  return text.slice(0, 1).toUpperCase() + text.slice(1);
};

const CAUSES: Readonly<Record<RunCause, (run: UnitRun, hasNewerRun: boolean) => RunDescription>> = {
  crash: (run, hasNewerRun) => ({
    label: "Crashed",
    detail: exitDetail(run.exitCode, hasNewerRun),
    tone: "danger",
  }),
  oom: (run, hasNewerRun) => ({
    label: "Ran out of memory",
    detail: exitDetail(run.exitCode, hasNewerRun),
    tone: "danger",
  }),
  planned_stop: () => ({
    label: "Stopped",
    detail: null,
    tone: "neutral",
  }),
  manual_stop: (run) => ({
    label: "Stopped outside alloco",
    detail: run.exitCode !== null && run.exitCode !== 0 ? `Exit code ${run.exitCode}` : null,
    tone: "warning",
  }),
  engine_restart: () => ({
    label: "Stopped during engine restart",
    detail: null,
    tone: "warning",
  }),
  unknown: () => ({
    label: "Ended (cause unknown)",
    detail: null,
    tone: "outline",
  }),
};

export const describeRun = (run: UnitRun, hasNewerRun: boolean): RunDescription => {
  if (run.cause === null) {
    return {
      label: run.exitedAt === null ? "Running" : "Ended",
      detail: null,
      tone: run.exitedAt === null ? "success" : "neutral",
    };
  }
  return CAUSES[run.cause](run, hasNewerRun);
};

/** Runs come newest first: memory is short when the last ended run ran out and the server is down since, or it keeps running out. */
export const outOfMemory = (runs: ReadonlyArray<Pick<UnitRun, "exitedAt" | "cause">>) => {
  const ended = runs.filter((run) => run.exitedAt !== null);
  if (ended[0]?.cause !== "oom") return false;
  const up = runs[0]?.exitedAt === null;
  return !up || ended.slice(0, 3).filter((run) => run.cause === "oom").length >= 2;
};

/** What a link to the Console asks to open: a run by id, or the run that crashed last by a moment. */
export interface RunLink {
  readonly run: string | null;
  readonly crashed: string | null;
}

/** A history line is filed moments after its run's exit is recorded, by another clock's reading. */
const FILED_SLACK_MS = 5000;

const crashed = (run: Pick<UnitRun, "cause">) => run.cause === "crash" || run.cause === "oom";

/** The saved run a Console link opens, if it still has logs. Runs come newest first. */
export const linkedRunOf = <Run extends Pick<UnitRun, "id" | "cause" | "exitedAt" | "hasLogs">>(
  runs: ReadonlyArray<Run>,
  link: RunLink,
): Run | undefined => {
  const kept = runs.filter((run) => run.hasLogs);
  if (link.run !== null) return kept.find((run) => run.id === link.run);
  if (link.crashed === null) return undefined;
  const by = Date.parse(link.crashed);
  const crashes = kept.filter(crashed);
  if (!Number.isFinite(by)) return crashes[0];
  return crashes.find(
    (run) => run.exitedAt !== null && Date.parse(run.exitedAt) <= by + FILED_SLACK_MS,
  );
};

export const logsText = (lines: ReadonlyArray<Schemas["ConsoleLine"]>): string =>
  lines.map((line) => stripAnsi(line.stream === "stdin" ? `> ${line.text}` : line.text)).join("\n");

export type LogsNotice =
  | { readonly kind: "aged_out" }
  | { readonly kind: "silent" }
  | { readonly kind: "cut"; readonly shown: number }
  | null;

export const logsNotice = (logs: RunLogs): LogsNotice => {
  if (!logs.available) return { kind: "aged_out" };
  if (logs.lines.length === 0) return { kind: "silent" };
  return logs.truncated ? { kind: "cut", shown: logs.lines.length } : null;
};
