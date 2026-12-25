import type { Html } from "effect/ui/html";

const TONES = [
  "bg-tone-game",
  "bg-chart-3",
  "bg-tone-database",
  "bg-chart-2",
  "bg-chart-4",
  "bg-tone-service",
] as const;

const toneOf = (id: string) => {
  const hash = Array.from(id, (char) => char.charCodeAt(0)).reduce(
    (sum, code) => (sum * 31 + code) % 997,
    0,
  );
  return TONES[hash % TONES.length] ?? TONES[0];
};

export const OrganisationMark = <M>(
  h: Html.H<M>,
  {
    id,
    name,
    small = false,
  }: {
    readonly id: string;
    readonly name: string;
    readonly small?: boolean;
  },
) =>
  h.span
    .class(
      "flex shrink-0 items-center justify-center font-semibold text-primary-foreground",
      small ? "size-5 rounded text-2xs" : "size-8 rounded-lg text-sm",
      toneOf(id),
    )
    .attr("aria-hidden", "true")
    .children(name.slice(0, 1).toUpperCase());
