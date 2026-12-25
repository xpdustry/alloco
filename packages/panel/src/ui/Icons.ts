import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import type { Html } from "effect/ui/html";
import * as Lucide from "lucide";

import { cn } from "./cn.ts";

const GLYPHS = {
  activity: Lucide.Activity,
  alert: Lucide.TriangleAlert,
  anvil: Lucide.Anvil,
  archive: Lucide.Archive,
  undo: Lucide.Undo2,
  redo: Lucide.Redo2,
  indent: Lucide.ListIndentIncrease,
  outdent: Lucide.ListIndentDecrease,
  tree: Lucide.FolderTree,
  image: Lucide.Image,
  duplicate: Lucide.CopyPlus,
  code: Lucide.Code,
  caseSensitive: Lucide.CaseSensitive,
  regex: Lucide.Regex,
  arrowDown: Lucide.ArrowDown,
  arrowLeft: Lucide.ArrowLeft,
  arrowRight: Lucide.ArrowRight,
  arrowsUpDown: Lucide.ArrowDownUp,
  arrowUp: Lucide.ArrowUp,
  ban: Lucide.Ban,
  bell: Lucide.Bell,
  blocks: Lucide.Blocks,
  book: Lucide.BookOpen,
  bot: Lucide.Bot,
  box: Lucide.Box,
  braces: Lucide.Braces,
  bug: Lucide.Bug,
  building: Lucide.Building2,
  calendar: Lucide.Calendar,
  calendarClock: Lucide.CalendarClock,
  cards: Lucide.LayoutGrid,
  chart: Lucide.ChartLine,
  chat: Lucide.MessageSquare,
  check: Lucide.Check,
  chevronDown: Lucide.ChevronDown,
  chevronLeft: Lucide.ChevronLeft,
  chevronRight: Lucide.ChevronRight,
  chevronsUpDown: Lucide.ChevronsUpDown,
  chevronsDownUp: Lucide.ChevronsDownUp,
  minus: Lucide.Minus,
  foldAll: Lucide.ListChevronsDownUp,
  sidebarClose: Lucide.PanelLeftClose,
  sidebarOpen: Lucide.PanelLeftOpen,
  chevronsUp: Lucide.ChevronsUp,
  chevronsDown: Lucide.ChevronsDown,
  clock: Lucide.Clock3,
  close: Lucide.X,
  cloud: Lucide.Cloud,
  cog: Lucide.Cog,
  command: Lucide.Command,
  console: Lucide.SquareTerminal,
  copy: Lucide.Copy,
  cpu: Lucide.Cpu,
  crown: Lucide.Crown,
  database: Lucide.Database,
  dot: Lucide.Dot,
  download: Lucide.Download,
  edit: Lucide.Pencil,
  enter: Lucide.CornerDownLeft,
  eraser: Lucide.Eraser,
  error: Lucide.CircleX,
  external: Lucide.ExternalLink,
  eye: Lucide.Eye,
  eyeOff: Lucide.EyeOff,
  factory: Lucide.Factory,
  file: Lucide.File,
  filePen: Lucide.FilePen,
  fileText: Lucide.FileText,
  filter: Lucide.ListFilter,
  folder: Lucide.Folder,
  folderPlus: Lucide.FolderPlus,
  funnel: Lucide.Funnel,
  gamepad: Lucide.Gamepad2,
  gateway: Lucide.Waypoints,
  gauge: Lucide.Gauge,
  git: Lucide.GitBranch,
  globe: Lucide.Globe,
  halted: Lucide.OctagonX,
  hammer: Lucide.Hammer,
  heart: Lucide.HeartPulse,
  hexagon: Lucide.Hexagon,
  hint: Lucide.Lightbulb,
  history: Lucide.History,
  incoming: Lucide.ArrowDownLeft,
  info: Lucide.Info,
  key: Lucide.KeyRound,
  layers: Lucide.Layers,
  link: Lucide.Link,
  list: Lucide.List,
  loader: Lucide.LoaderCircle,
  lock: Lucide.Lock,
  logout: Lucide.LogOut,
  mail: Lucide.Mail,
  maximize: Lucide.Maximize2,
  memory: Lucide.MemoryStick,
  monitor: Lucide.Monitor,
  more: Lucide.MoreHorizontal,
  move: Lucide.FolderInput,
  music: Lucide.Music,
  network: Lucide.Network,
  order: Lucide.ListOrdered,
  outgoing: Lucide.ArrowUpRight,
  package: Lucide.Package,
  palette: Lucide.Palette,
  paw: Lucide.PawPrint,
  pause: Lucide.Pause,
  pending: Lucide.CircleDashed,
  pin: Lucide.Pin,
  pinOff: Lucide.PinOff,
  play: Lucide.Play,
  plug: Lucide.Plug,
  plus: Lucide.Plus,
  plusSquare: Lucide.SquarePlus,
  power: Lucide.Power,
  pulse: Lucide.Activity,
  redirect: Lucide.CornerUpRight,
  refresh: Lucide.RefreshCw,
  restart: Lucide.RotateCcw,
  save: Lucide.Save,
  scroll: Lucide.ScrollText,
  search: Lucide.Search,
  send: Lucide.Send,
  server: Lucide.Server,
  settings: Lucide.Settings,
  share: Lucide.Share2,
  shield: Lucide.Shield,
  shieldCheck: Lucide.ShieldCheck,
  shieldHalf: Lucide.ShieldHalf,
  sidebar: Lucide.PanelLeft,
  sliders: Lucide.SlidersHorizontal,
  smartphone: Lucide.Smartphone,
  star: Lucide.Star,
  stop: Lucide.Square,
  storage: Lucide.HardDrive,
  success: Lucide.CircleCheck,
  swords: Lucide.Swords,
  table: Lucide.Table,
  terminal: Lucide.Terminal,
  timer: Lucide.Timer,
  toEnd: Lucide.ArrowDownToLine,
  trash: Lucide.Trash2,
  trees: Lucide.Trees,
  unplug: Lucide.Unplug,
  upload: Lucide.Upload,
  user: Lucide.User,
  userPlus: Lucide.UserPlus,
  users: Lucide.Users,
  wallet: Lucide.Wallet,
  shareIos: Lucide.Share,
  textStart: Lucide.TextAlignStart,
  workflow: Lucide.Workflow,
  wrap: Lucide.WrapText,
  wrench: Lucide.Wrench,
} as const;

export const IconName = Schema.Literals(Struct.keys(GLYPHS));
export type IconName = typeof IconName.Type;

const shapeOf = <M>(h: Html.H<M>, tag: string) => {
  switch (tag) {
    case "circle":
      return h.circle;
    case "ellipse":
      return h.ellipse;
    case "line":
      return h.line;
    case "polygon":
      return h.polygon;
    case "polyline":
      return h.polyline;
    case "rect":
      return h.rect;
    default:
      return h.path;
  }
};

export const Glyph = <M>(h: Html.H<M>, node: Lucide.IconNode, className?: string) =>
  h.svg
    .class(cn("lucide size-4 shrink-0", className))
    .attrs({
      xmlns: "http://www.w3.org/2000/svg",
      width: "24",
      height: "24",
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    })
    .children(
      node.map(([tag, attributes]) =>
        shapeOf(h, tag).attrs(
          Object.fromEntries(Object.entries(attributes).map(([key, value]) => [key, `${value}`])),
        ),
      ),
    );

export const Icon = <M>(h: Html.H<M>, name: IconName, className?: string) =>
  Glyph(h, GLYPHS[name], className);

export const Spinner = <M>(h: Html.H<M>, className?: string) =>
  Icon(h, "loader", cn("animate-grace-spin opacity-0 motion-reduce:animate-grace-in", className))
    .attr("data-slot", "spinner")
    .attrs({ role: "status", "aria-label": "Loading", "aria-hidden": undefined });
