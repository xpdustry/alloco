import type { Catalog } from "@alloco/contract";
import type { Html } from "effect/ui/html";
import * as Lucide from "lucide";

import { accentOf, COLOUR_IDS, tintOf } from "../ui/accent.ts";
import { cn } from "../ui/cn.ts";
import { Glyph } from "../ui/Icons.ts";

type Look = Catalog.ProjectLook;
type Styled = Pick<Catalog.Project, "id" | "name" | "look">;

interface ProjectGlyph {
  readonly id: string;
  readonly node: Lucide.IconNode;
  /** Words a search also matches, besides the id. */
  readonly aliases: string;
}

const PROJECT_GLYPHS: ReadonlyArray<ProjectGlyph> = [
  { id: "folder", node: Lucide.Folder, aliases: "default project" },
  { id: "gamepad", node: Lucide.Gamepad2, aliases: "game play gaming mindustry" },
  { id: "pickaxe", node: Lucide.Pickaxe, aliases: "mining minecraft" },
  { id: "swords", node: Lucide.Swords, aliases: "pvp fight" },
  { id: "box", node: Lucide.Box, aliases: "cube block" },
  { id: "crown", node: Lucide.Crown, aliases: "king hub" },
  { id: "rocket", node: Lucide.Rocket, aliases: "launch space" },
  { id: "zap", node: Lucide.Zap, aliases: "power energy" },
  { id: "flame", node: Lucide.Flame, aliases: "fire hot" },
  { id: "globe", node: Lucide.Globe, aliases: "web site world" },
  { id: "code", node: Lucide.Code, aliases: "dev api" },
  { id: "server", node: Lucide.Server, aliases: "host machine" },
  { id: "database", node: Lucide.Database, aliases: "db postgres mysql sql" },
  { id: "layers", node: Lucide.Layers, aliases: "redis valkey cache queue" },
  { id: "package", node: Lucide.Package, aliases: "image container packages maven registry" },
  { id: "key", node: Lucide.KeyRound, aliases: "auth keycloak login" },
  { id: "shield", node: Lucide.Shield, aliases: "security protect moderation" },
  { id: "terminal", node: Lucide.Terminal, aliases: "shell console cli" },
  { id: "chart", node: Lucide.ChartLine, aliases: "metrics stats monitor observability" },
  { id: "radio", node: Lucide.Radio, aliases: "stream broadcast" },
  { id: "music", node: Lucide.Music, aliases: "audio sound" },
  { id: "chat", node: Lucide.MessageSquare, aliases: "message discord bot" },
  { id: "mail", node: Lucide.Mail, aliases: "email smtp" },
  { id: "book", node: Lucide.BookOpen, aliases: "docs wiki" },
  { id: "map", node: Lucide.Map, aliases: "world atlas" },
  { id: "store", node: Lucide.Store, aliases: "shop market" },
  { id: "heart", node: Lucide.Heart, aliases: "favourite love" },
  { id: "star", node: Lucide.Star, aliases: "favourite important" },
  { id: "sparkles", node: Lucide.Sparkles, aliases: "new magic" },
  { id: "leaf", node: Lucide.Leaf, aliases: "eco green nature" },
  { id: "anchor", node: Lucide.Anchor, aliases: "port harbour" },
  { id: "bot", node: Lucide.Bot, aliases: "agent robot" },
  { id: "cloud", node: Lucide.Cloud, aliases: "hosting weather" },
  { id: "hard drive", node: Lucide.HardDrive, aliases: "disk storage nas files" },
  { id: "container", node: Lucide.Container, aliases: "docker pod runtime" },
  { id: "git branch", node: Lucide.GitBranch, aliases: "repo source version" },
  { id: "workflow", node: Lucide.Workflow, aliases: "pipeline build deploy" },
  { id: "network", node: Lucide.Network, aliases: "proxy router gateway" },
  { id: "cable", node: Lucide.Cable, aliases: "connection integration" },
  { id: "plug", node: Lucide.Plug, aliases: "plugin socket" },
  { id: "cpu", node: Lucide.Cpu, aliases: "hardware processor" },
  { id: "memory stick", node: Lucide.MemoryStick, aliases: "ram hardware" },
  { id: "gauge", node: Lucide.Gauge, aliases: "speed performance" },
  { id: "activity", node: Lucide.Activity, aliases: "monitor uptime health" },
  { id: "bug", node: Lucide.Bug, aliases: "issue dev test" },
  { id: "file code", node: Lucide.FileCode, aliases: "config script" },
  { id: "binary", node: Lucide.Binary, aliases: "data bits" },
  { id: "braces", node: Lucide.Braces, aliases: "json software" },
  { id: "castle", node: Lucide.Castle, aliases: "strategy kingdom" },
  { id: "dices", node: Lucide.Dices, aliases: "games tabletop random" },
  { id: "ghost", node: Lucide.Ghost, aliases: "spooky arcade" },
  { id: "trophy", node: Lucide.Trophy, aliases: "winner match" },
  { id: "trees", node: Lucide.Trees, aliases: "forest survival" },
  { id: "mountain", node: Lucide.Mountain, aliases: "terrain world" },
  { id: "fish", node: Lucide.Fish, aliases: "ocean sea" },
  { id: "plane", node: Lucide.Plane, aliases: "travel flight" },
  { id: "headphones", node: Lucide.Headphones, aliases: "listen podcast" },
  { id: "camera", node: Lucide.Camera, aliases: "photo image" },
  { id: "clapperboard", node: Lucide.Clapperboard, aliases: "film movies video" },
  { id: "palette", node: Lucide.Palette, aliases: "design art" },
  { id: "telescope", node: Lucide.Telescope, aliases: "stars space" },
  { id: "graduation cap", node: Lucide.GraduationCap, aliases: "school learning" },
  { id: "coffee", node: Lucide.Coffee, aliases: "cafe java" },
  { id: "umbrella", node: Lucide.Umbrella, aliases: "rain protection" },
];

/** Icons whose id or aliases contain every word of `query`. */
export const searchGlyphs = (query: string): ReadonlyArray<ProjectGlyph> => {
  const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  return PROJECT_GLYPHS.filter(({ id, aliases }) =>
    words.every((word) => `${id} ${aliases}`.includes(word)),
  );
};

const GENERIC = new Set(["dev", "test", "default", "project"]);

/** Whole words only: "mail" suggests an envelope, "mailbox" does not. */
const SUGGESTIONS: ReadonlyMap<string, string> = new Map([
  ...PROJECT_GLYPHS.flatMap(({ id, aliases }) =>
    aliases
      .split(" ")
      .filter((word) => !GENERIC.has(word))
      .map((word) => [word, id] as const),
  ).toReversed(),
  ...PROJECT_GLYPHS.map(({ id }) => [id, id] as const),
]);

export const suggestedLook = (id: string, name: string): Look => ({
  icon:
    name
      .toLowerCase()
      .split(/[^a-z0-9]+/u)
      .map((word) => SUGGESTIONS.get(word))
      .find((icon) => icon !== undefined) ?? "folder",
  color: COLOUR_IDS[tintOf(id)] ?? "neutral",
});

const lookOf = ({ id, name, look }: Styled): Look => look ?? suggestedLook(id, name);

const nodeOf = (icon: string) =>
  (PROJECT_GLYPHS.find(({ id }) => id === icon) ?? PROJECT_GLYPHS[0])?.node ?? Lucide.Folder;

/** A project's bare icon in its colour, as the sidebar shows it. */
export const ProjectGlyph = <M>(h: Html.H<M>, project: Styled, className?: string) =>
  Glyph(h, nodeOf(lookOf(project).icon), cn(accentOf(project), className));

/** A project's icon on its tinted square. */
export const ProjectTile = <M>(h: Html.H<M>, project: Styled, className = "size-10") =>
  h.span
    .class(
      cn(
        "grid shrink-0 place-items-center rounded-lg",
        accentOf(project) === null ? "bg-muted text-muted-foreground" : "accent-tile",
        accentOf(project),
        className,
      ),
    )
    .attr("aria-hidden", "true")
    .children(Glyph(h, nodeOf(lookOf(project).icon), "size-1/2"));
