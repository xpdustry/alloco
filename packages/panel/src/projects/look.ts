/**
 * Each project's icon and colour, picked per browser and kept in localStorage like pins: a
 * project nobody picked for shows the folder in neutral.
 */
import {
  Anchor,
  BookOpen,
  Bot,
  Box,
  ChartLine,
  Code,
  Crown,
  Database,
  Flame,
  Folder,
  Gamepad2,
  Globe,
  Heart,
  KeyRound,
  Layers,
  Leaf,
  Mail,
  Map as MapIcon,
  MessageSquare,
  Music,
  Package,
  Pickaxe,
  Radio,
  Rocket,
  Server,
  Shield,
  Sparkles,
  Star,
  Store,
  Swords,
  Terminal,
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
  { id: "gamepad", glyph: Gamepad2, aliases: "game play" },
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
  { id: "package", glyph: Package, aliases: "image container" },
  { id: "key", glyph: KeyRound, aliases: "auth keycloak login" },
  { id: "shield", glyph: Shield, aliases: "security protect" },
  { id: "terminal", glyph: Terminal, aliases: "shell console cli" },
  { id: "chart", glyph: ChartLine, aliases: "metrics stats monitor" },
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
  {
    id: "green",
    label: "Green",
    bg: "bg-green-400/15",
    fg: "text-green-400",
    swatch: "bg-green-400",
  },
  { id: "cyan", label: "Cyan", bg: "bg-cyan-400/15", fg: "text-cyan-300", swatch: "bg-cyan-300" },
  { id: "blue", label: "Blue", bg: "bg-blue-300/15", fg: "text-blue-300", swatch: "bg-blue-300" },
  {
    id: "indigo",
    label: "Indigo",
    bg: "bg-indigo-300/15",
    fg: "text-indigo-300",
    swatch: "bg-indigo-300",
  },
  {
    id: "violet",
    label: "Violet",
    bg: "bg-purple-400/15",
    fg: "text-purple-400",
    swatch: "bg-purple-400",
  },
  { id: "pink", label: "Pink", bg: "bg-pink-300/15", fg: "text-pink-300", swatch: "bg-pink-300" },
];

export interface Look {
  readonly icon: string;
  readonly color: string;
}

export const DEFAULT_LOOK: Look = { icon: "folder", color: "neutral" };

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

export const lookOf = (all: ReadonlyMap<string, Look>, project: string): Look =>
  all.get(project) ?? DEFAULT_LOOK;

export const saveLook = (project: string, look: Look) => {
  const next = new Map(looks());
  if (look.icon === DEFAULT_LOOK.icon && look.color === DEFAULT_LOOK.color) next.delete(project);
  else next.set(project, look);
  cache = next;
  try {
    globalThis.localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(next)));
  } catch {}
  for (const notify of listeners) notify();
};
