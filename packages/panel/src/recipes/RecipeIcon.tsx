import {
  Anvil,
  Factory,
  Network,
  Trees,
  Box,
  Database,
  Gamepad2,
  Globe,
  Hexagon,
  Layers,
  Shield,
} from "lucide-react";

import type { Schemas } from "../api/client.ts";
import { cn } from "../ui/cn.ts";
import { categoryOf, recipeTerms } from "./categories.ts";

const ICONS = {
  game: [Gamepad2, "bg-tone-game/12 text-tone-game"],
  web: [Globe, "bg-tone-web/12 text-tone-web"],
  database: [Database, "bg-tone-database/12 text-tone-database"],
  auth: [Shield, "bg-tone-service/12 text-tone-service"],
  tooling: [Layers, "bg-tone-service/12 text-tone-service"],
} as const;

const GAMES = {
  claj: Network,
  forge: Anvil,
  paper: Box,
  minecraft: Box,
  mindustry: Hexagon,
  satisfactory: Factory,
  terraria: Trees,
  velocity: Network,
} as const;

export function RecipeIcon({
  recipe,
  large = false,
}: {
  readonly recipe: Schemas["Recipe"];
  readonly large?: boolean;
}) {
  const key = categoryOf(recipe);
  const terms = recipeTerms(recipe);
  const [Default, tone] = ICONS[key];
  const Glyph =
    key === "game"
      ? (Object.entries(GAMES).find(([word]) => terms.has(word))?.[1] ?? Default)
      : Default;
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-lg",
        large ? "size-10" : "size-9",
        tone,
      )}
    >
      <Glyph className={large ? "size-5" : "size-4.5"} />
    </span>
  );
}
