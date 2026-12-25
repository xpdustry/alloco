import type { Files } from "@alloco/contract";
import type { Html } from "effect/ui/html";
import * as Lucide from "lucide";

import { cn } from "../ui/cn.ts";
import { type FileGlyphName, glyphOf } from "./fileGlyphs.ts";

const Svg = <M>(h: Html.H<M>, shapes: Lucide.IconNode, className: string) =>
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
      shapes.map(([tag, attributes]) =>
        (tag === "circle" ? h.circle : tag === "ellipse" ? h.ellipse : h.path).attrs(
          Object.fromEntries(Object.entries(attributes).map(([key, value]) => [key, `${value}`])),
        ),
      ),
    );

const LOOKS: Readonly<
  Record<FileGlyphName | "root" | "folderOpen", readonly [Lucide.IconNode, string]>
> = {
  root: [Lucide.HardDrive, "text-muted-foreground"],
  folder: [Lucide.Folder, "fill-brand/15 text-chart-1"],
  folderOpen: [Lucide.FolderOpen, "fill-brand/15 text-chart-1"],
  link: [Lucide.FileSymlink, "text-muted-foreground"],
  config: [Lucide.FileBraces, "text-chart-1/80"],
  code: [Lucide.FileCode, "text-chart-2/80"],
  shell: [Lucide.FileTerminal, "text-chart-3/80"],
  archive: [Lucide.FileArchive, "text-chart-5/80"],
  text: [Lucide.FileText, "text-muted-foreground"],
  table: [Lucide.FileSpreadsheet, "text-chart-3/80"],
  image: [Lucide.FileImage, "text-chart-4/80"],
  video: [Lucide.FilePlay, "text-chart-4/80"],
  audio: [Lucide.FileMusic, "text-chart-4/80"],
  database: [Lucide.Database, "text-tone-database/80"],
  key: [Lucide.FileKey, "text-warning/80"],
  file: [Lucide.File, "text-muted-foreground"],
};

export const FileGlyph = <M>(
  h: Html.H<M>,
  entry: Pick<Files.FileEntry, "type" | "name">,
  className?: string,
) => {
  const [shapes, tone] = LOOKS[glyphOf(entry)];
  return Svg(h, shapes, cn(tone, className));
};

export const FolderGlyph = <M>(h: Html.H<M>, look: "root" | "folder" | "folderOpen") =>
  Svg(h, ...LOOKS[look]);

const MARKS = {
  collapse: Lucide.ListChevronsDownUp,
  hide: Lucide.PanelLeftClose,
  mixed: Lucide.Minus,
  show: Lucide.PanelLeftOpen,
  tree: Lucide.FolderTree,
  refresh: Lucide.RefreshCw,
  sort: Lucide.ArrowUpDown,
  unsorted: Lucide.ChevronsUpDown,
  ascending: Lucide.ArrowUp,
  descending: Lucide.ArrowDown,
} as const;

export const FileMark = <M>(h: Html.H<M>, name: keyof typeof MARKS, className = "") =>
  Svg(h, MARKS[name], className);
