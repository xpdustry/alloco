import {
  Database,
  File,
  FileArchive,
  FileBraces,
  FileCode,
  FileImage,
  FileKey,
  FileMusic,
  FilePlay,
  FileSpreadsheet,
  FileSymlink,
  FileTerminal,
  FileText,
  Folder,
  FolderOpen,
  HardDrive,
  type LucideIcon,
} from "lucide-react";

import { cn } from "../ui/cn.ts";
import { glyphOf, type Glyph, type Shape } from "./glyphs.ts";

const LOOKS: Readonly<Record<Glyph, { readonly icon: LucideIcon; readonly tone: string }>> = {
  root: { icon: HardDrive, tone: "text-muted-foreground" },
  folder: { icon: Folder, tone: "fill-brand/15 text-chart-1" },
  folderOpen: { icon: FolderOpen, tone: "fill-brand/15 text-chart-1" },
  link: { icon: FileSymlink, tone: "text-muted-foreground" },
  config: { icon: FileBraces, tone: "text-chart-1/80" },
  code: { icon: FileCode, tone: "text-chart-2/80" },
  shell: { icon: FileTerminal, tone: "text-chart-3/80" },
  archive: { icon: FileArchive, tone: "text-chart-5/80" },
  text: { icon: FileText, tone: "text-muted-foreground" },
  table: { icon: FileSpreadsheet, tone: "text-chart-3/80" },
  image: { icon: FileImage, tone: "text-chart-4/80" },
  video: { icon: FilePlay, tone: "text-chart-4/80" },
  audio: { icon: FileMusic, tone: "text-chart-4/80" },
  database: { icon: Database, tone: "text-tone-database/80" },
  key: { icon: FileKey, tone: "text-warning/80" },
  file: { icon: File, tone: "text-muted-foreground" },
};

export function EntryGlyph({
  shape,
  name,
  open = false,
  className,
}: {
  readonly shape: Shape;
  readonly name: string;
  readonly open?: boolean;
  readonly className?: string;
}) {
  const look = LOOKS[glyphOf(shape, name, open)];
  return <look.icon aria-hidden className={cn("size-4 shrink-0", look.tone, className)} />;
}
