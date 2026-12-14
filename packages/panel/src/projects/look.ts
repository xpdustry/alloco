/**
 * Each project's icon and colour, picked per browser and kept in localStorage like pins: a
 * project without a saved choice gets a suggested glyph and a stable tint.
 */
import {
  Activity,
  Anchor,
  Binary,
  BookOpen,
  Bot,
  Box,
  Braces,
  Bug,
  Cable,
  Camera,
  Castle,
  ChartLine,
  Clapperboard,
  Cloud,
  Code,
  Coffee,
  Container,
  Cpu,
  Crown,
  Database,
  Dices,
  FileCode,
  Fish,
  Flame,
  Folder,
  Gamepad2,
  Gauge,
  Ghost,
  GitBranch,
  Globe,
  GraduationCap,
  HardDrive,
  Headphones,
  Heart,
  KeyRound,
  Layers,
  Leaf,
  Mail,
  Map as MapIcon,
  MemoryStick,
  MessageSquare,
  Mountain,
  Music,
  Network,
  Package,
  Palette,
  Pickaxe,
  Plane,
  Plug,
  Radio,
  Rocket,
  Server,
  Shield,
  Sparkles,
  Star,
  Store,
  Swords,
  Telescope,
  Terminal,
  Trees,
  Trophy,
  Umbrella,
  Workflow,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { useSyncExternalStore } from "react";

interface Glyph {
  readonly id: string;
  readonly glyph: LucideIcon;
  /** Words a search also matches, besides the id. */
  readonly aliases: string;
}

const GLYPHS: ReadonlyArray<Glyph> = [
  { id: "folder", glyph: Folder, aliases: "default project" },
  { id: "gamepad", glyph: Gamepad2, aliases: "game play gaming mindustry" },
  { id: "pickaxe", glyph: Pickaxe, aliases: "mining minecraft" },
  { id: "swords", glyph: Swords, aliases: "pvp fight" },
  { id: "box", glyph: Box, aliases: "cube block" },
  { id: "crown", glyph: Crown, aliases: "king hub" },
  { id: "rocket", glyph: Rocket, aliases: "launch space" },
  { id: "zap", glyph: Zap, aliases: "power energy" },
  { id: "flame", glyph: Flame, aliases: "fire hot" },
  { id: "globe", glyph: Globe, aliases: "web site world" },
  { id: "code", glyph: Code, aliases: "dev api" },
  { id: "server", glyph: Server, aliases: "host machine" },
  { id: "database", glyph: Database, aliases: "db postgres mysql sql" },
  { id: "layers", glyph: Layers, aliases: "redis valkey cache queue" },
  { id: "package", glyph: Package, aliases: "image container packages maven registry" },
  { id: "key", glyph: KeyRound, aliases: "auth keycloak login" },
  { id: "shield", glyph: Shield, aliases: "security protect moderation" },
  { id: "terminal", glyph: Terminal, aliases: "shell console cli" },
  { id: "chart", glyph: ChartLine, aliases: "metrics stats monitor observability" },
  { id: "radio", glyph: Radio, aliases: "stream broadcast" },
  { id: "music", glyph: Music, aliases: "audio sound" },
  { id: "chat", glyph: MessageSquare, aliases: "message discord bot" },
  { id: "mail", glyph: Mail, aliases: "email smtp" },
  { id: "book", glyph: BookOpen, aliases: "docs wiki" },
  { id: "map", glyph: MapIcon, aliases: "world atlas" },
  { id: "store", glyph: Store, aliases: "shop market" },
  { id: "heart", glyph: Heart, aliases: "favourite love" },
  { id: "star", glyph: Star, aliases: "favourite important" },
  { id: "sparkles", glyph: Sparkles, aliases: "new magic" },
  { id: "leaf", glyph: Leaf, aliases: "eco green nature" },
  { id: "anchor", glyph: Anchor, aliases: "port harbour" },
  { id: "bot", glyph: Bot, aliases: "agent robot" },
  { id: "cloud", glyph: Cloud, aliases: "hosting weather" },
  { id: "hard drive", glyph: HardDrive, aliases: "disk storage nas files" },
  { id: "container", glyph: Container, aliases: "docker pod runtime" },
  { id: "git branch", glyph: GitBranch, aliases: "repo source version" },
  { id: "workflow", glyph: Workflow, aliases: "pipeline build deploy" },
  { id: "network", glyph: Network, aliases: "proxy router gateway" },
  { id: "cable", glyph: Cable, aliases: "connection integration" },
  { id: "plug", glyph: Plug, aliases: "plugin socket" },
  { id: "cpu", glyph: Cpu, aliases: "hardware processor" },
  { id: "memory stick", glyph: MemoryStick, aliases: "ram hardware" },
  { id: "gauge", glyph: Gauge, aliases: "speed performance" },
  { id: "activity", glyph: Activity, aliases: "monitor uptime health" },
  { id: "bug", glyph: Bug, aliases: "issue dev test" },
  { id: "file code", glyph: FileCode, aliases: "config script" },
  { id: "binary", glyph: Binary, aliases: "data bits" },
  { id: "braces", glyph: Braces, aliases: "json software" },
  { id: "castle", glyph: Castle, aliases: "strategy kingdom" },
  { id: "dices", glyph: Dices, aliases: "games tabletop random" },
  { id: "ghost", glyph: Ghost, aliases: "spooky arcade" },
  { id: "trophy", glyph: Trophy, aliases: "winner match" },
  { id: "trees", glyph: Trees, aliases: "forest survival" },
  { id: "mountain", glyph: Mountain, aliases: "terrain world" },
  { id: "fish", glyph: Fish, aliases: "ocean sea" },
  { id: "plane", glyph: Plane, aliases: "travel flight" },
  { id: "headphones", glyph: Headphones, aliases: "listen podcast" },
  { id: "camera", glyph: Camera, aliases: "photo image" },
  { id: "clapperboard", glyph: Clapperboard, aliases: "film movies video" },
  { id: "palette", glyph: Palette, aliases: "design art" },
  { id: "telescope", glyph: Telescope, aliases: "stars space" },
  { id: "graduation cap", glyph: GraduationCap, aliases: "school learning" },
  { id: "coffee", glyph: Coffee, aliases: "cafe java" },
  { id: "umbrella", glyph: Umbrella, aliases: "rain protection" },
];

interface Colour {
  readonly id: string;
  readonly label: string;
  /** Tile background, tinted at about 15% so tiles stay calm. */
  readonly bg: string;
  /** Glyph colour; `null` keeps the surrounding text colour (Neutral in the sidebar). */
  readonly fg: string | null;
  /** The swatch in the picker. */
  readonly swatch: string;
}

/** Orange and amber are left out: next to alerts they would read as "needs attention". */
export const COLOURS: ReadonlyArray<Colour> = [
  { id: "neutral", label: "Neutral", bg: "bg-muted", fg: null, swatch: "bg-stone-300" },
  { id: "rose", label: "Rose", bg: "bg-rose-300/15", fg: "text-rose-300", swatch: "bg-rose-300" },
  { id: "pink", label: "Pink", bg: "bg-pink-300/15", fg: "text-pink-300", swatch: "bg-pink-300" },
  {
    id: "fuchsia",
    label: "Fuchsia",
    bg: "bg-fuchsia-300/15",
    fg: "text-fuchsia-300",
    swatch: "bg-fuchsia-300",
  },
  {
    id: "violet",
    label: "Violet",
    bg: "bg-purple-400/15",
    fg: "text-purple-400",
    swatch: "bg-purple-400",
  },
  {
    id: "purple",
    label: "Lavender",
    bg: "bg-violet-300/15",
    fg: "text-violet-300",
    swatch: "bg-violet-300",
  },
  {
    id: "indigo",
    label: "Indigo",
    bg: "bg-indigo-300/15",
    fg: "text-indigo-300",
    swatch: "bg-indigo-300",
  },
  { id: "blue", label: "Blue", bg: "bg-blue-300/15", fg: "text-blue-300", swatch: "bg-blue-300" },
  { id: "sky", label: "Sky", bg: "bg-sky-300/15", fg: "text-sky-300", swatch: "bg-sky-300" },
  { id: "cyan", label: "Cyan", bg: "bg-cyan-400/15", fg: "text-cyan-300", swatch: "bg-cyan-300" },
  { id: "teal", label: "Teal", bg: "bg-teal-300/15", fg: "text-teal-300", swatch: "bg-teal-300" },
  {
    id: "emerald",
    label: "Emerald",
    bg: "bg-emerald-300/15",
    fg: "text-emerald-300",
    swatch: "bg-emerald-300",
  },
  {
    id: "green",
    label: "Green",
    bg: "bg-green-400/15",
    fg: "text-green-400",
    swatch: "bg-green-400",
  },
  { id: "lime", label: "Lime", bg: "bg-lime-300/15", fg: "text-lime-300", swatch: "bg-lime-300" },
  {
    id: "yellow",
    label: "Lemon",
    bg: "bg-yellow-200/15",
    fg: "text-yellow-200",
    swatch: "bg-yellow-200",
  },
  {
    id: "stone",
    label: "Taupe",
    bg: "bg-stone-400/15",
    fg: "text-stone-400",
    swatch: "bg-stone-400",
  },
];

export interface Look {
  readonly icon: string;
  readonly color: string;
}

const [NEUTRAL] = COLOURS;

/** Each glyph by id on a null-prototype lookup; an unknown or inherited key falls back to Folder. */
const GLYPH_MAP: Record<string, LucideIcon> = Object.create(null);
for (const each of GLYPHS) GLYPH_MAP[each.id] = each.glyph;
export const GLYPH_BY_ID: Readonly<Record<string, LucideIcon>> = GLYPH_MAP;

export const colourOf = (look: Look): Colour | undefined =>
  COLOURS.find((each) => each.id === look.color) ?? NEUTRAL;

/** Icons whose id or aliases hold every word of `query`. */
export const searchGlyphs = (query: string): ReadonlyArray<Glyph> => {
  const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  return GLYPHS.filter((each) => {
    const haystack = `${each.id} ${each.aliases}`;
    return words.every((word) => haystack.includes(word));
  });
};

const KEY = "alloco:project-looks";
const listeners = new Set<() => void>();
let cache: ReadonlyMap<string, Look> | null = null;

const isLook = (value: unknown): value is Look =>
  typeof value === "object" &&
  value !== null &&
  "icon" in value &&
  "color" in value &&
  typeof value.icon === "string" &&
  typeof value.color === "string";

export const parseLooks = (raw: string | null): ReadonlyMap<string, Look> => {
  try {
    const value: unknown = JSON.parse(raw ?? "{}");
    if (typeof value !== "object" || value === null || Array.isArray(value)) return new Map();
    return new Map(
      Object.entries(value).filter((entry): entry is [string, Look] => isLook(entry[1])),
    );
  } catch {
    return new Map();
  }
};

const stored = () => {
  try {
    return globalThis.localStorage.getItem(KEY);
  } catch {
    return null;
  }
};

const looks = () => {
  cache ??= parseLooks(stored());
  return cache;
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    // storage event sets key to null when another tab calls localStorage.clear().
    if (event.key !== null && event.key !== KEY) return;
    cache = null;
    listener();
  };
  globalThis.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    globalThis.removeEventListener("storage", onStorage);
  };
};

/** Every project's look, so a list reads them all from one subscription. */
export const useLooks = () => useSyncExternalStore(subscribe, looks);

// Match whole words only. "mail" should suggest an envelope, "mailbox" should not.
const suggestions = new Map<string, string>();
const generic = new Set(["dev", "test", "default", "project"]);
for (const { id, aliases } of GLYPHS) {
  for (const word of aliases.split(" ")) {
    if (!generic.has(word) && !suggestions.has(word)) suggestions.set(word, id);
  }
}
for (const { id } of GLYPHS) suggestions.set(id, id);
const tints = COLOURS.filter((colour) => colour.fg !== null);

export const suggestedLook = (id: string, name: string): Look => {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const words = name.toLowerCase().split(/[^a-z0-9]+/u);
  const icon = words.map((word) => suggestions.get(word)).find((value) => value !== undefined);
  return {
    icon: icon ?? "folder",
    color: tints[hash % tints.length]?.id ?? "neutral",
  };
};

export const lookOf = (all: ReadonlyMap<string, Look>, project: string, name: string): Look =>
  all.get(project) ?? suggestedLook(project, name);

export const saveLook = (project: string, look: Look | null) => {
  const next = new Map(looks());
  if (look === null) next.delete(project);
  else next.set(project, look);
  cache = next;
  try {
    globalThis.localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(next)));
  } catch {}
  for (const notify of listeners) notify();
};
