import { cn } from "../ui/cn.ts";

const MARKS = [
  "bg-tone-game",
  "bg-chart-3",
  "bg-tone-database",
  "bg-chart-2",
  "bg-chart-4",
  "bg-tone-service",
] as const;

const markOf = (id: string) => {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) % 997;
  return MARKS[hash % MARKS.length];
};

export function OrgMark({
  id,
  name,
  size = "default",
}: {
  readonly id: string;
  readonly name: string;
  readonly size?: "sm" | "default" | "lg";
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center font-semibold text-primary-foreground",
        size === "sm" && "size-5 rounded text-2xs",
        size === "default" && "size-8 rounded-lg text-sm",
        size === "lg" && "size-10 rounded-lg text-base",
        markOf(id),
      )}
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}
