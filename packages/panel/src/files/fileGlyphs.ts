import type { Files } from "@alloco/contract";

type FileKind =
  | "config"
  | "code"
  | "shell"
  | "archive"
  | "text"
  | "table"
  | "image"
  | "video"
  | "audio"
  | "database"
  | "key"
  | "file";

export type FileGlyphName = FileKind | "folder" | "link";

const EXTENSIONS: ReadonlyArray<readonly [FileKind, string]> = [
  ["config", "json jsonc json5 yaml yml toml ini conf cfg properties xml env"],
  ["code", "js mjs cjs ts tsx jsx java kt kts py rs go c cpp h cs rb php lua css scss html sql"],
  ["shell", "sh bash zsh fish bat cmd ps1"],
  ["archive", "zip tar gz tgz xz txz zst tzst bz2 7z rar jar war"],
  ["text", "txt md markdown log rst"],
  ["table", "csv tsv"],
  ["image", "png jpg jpeg gif webp avif svg ico bmp"],
  ["video", "mp4 m4v webm ogv mov mkv avi"],
  ["audio", "mp3 ogg oga opus wav flac m4a aac"],
  ["database", "db sqlite sqlite3"],
  ["key", "pem key crt cer pub p12 jks"],
];

const BY_EXTENSION: ReadonlyMap<string, FileKind> = new Map(
  EXTENSIONS.flatMap(([kind, extensions]) =>
    extensions.split(" ").map((each) => [each, kind] as const),
  ),
);

const BY_NAME: ReadonlyMap<string, FileKind> = new Map([
  ["dockerfile", "code"],
  ["containerfile", "code"],
  ["makefile", "code"],
  [".bashrc", "shell"],
  [".bash_profile", "shell"],
  [".bash_logout", "shell"],
  [".profile", "shell"],
  [".zshrc", "shell"],
  [".env", "config"],
]);

const kindOf = (name: string): FileKind => {
  const lower = name.toLowerCase();
  const named = BY_NAME.get(lower);
  if (named !== undefined) return named;
  if (lower.startsWith(".env.")) return "config";
  const dot = lower.lastIndexOf(".");
  return dot <= 0 ? "file" : (BY_EXTENSION.get(lower.slice(dot + 1)) ?? "file");
};

export const glyphOf = ({ type, name }: Pick<Files.FileEntry, "type" | "name">): FileGlyphName => {
  if (type === "directory") return "folder";
  if (type === "symlink") return "link";
  return type === "file" ? kindOf(name) : "file";
};
