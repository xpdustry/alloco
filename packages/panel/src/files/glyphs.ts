export type Glyph =
  | "root"
  | "folder"
  | "folderOpen"
  | "link"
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

export type Shape = "root" | "folder" | "link" | "file";

type FileGlyph = Exclude<Glyph, "root" | "folder" | "folderOpen" | "link">;

const EXTENSIONS: ReadonlyArray<readonly [FileGlyph, string]> = [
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

const BY_EXTENSION: ReadonlyMap<string, FileGlyph> = new Map(
  EXTENSIONS.flatMap(([glyph, extensions]) =>
    extensions.split(" ").map((each) => [each, glyph] as const),
  ),
);

const BY_NAME: ReadonlyMap<string, FileGlyph> = new Map([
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

const fileGlyphOf = (name: string): FileGlyph => {
  const lower = name.toLowerCase();
  const named = BY_NAME.get(lower);
  if (named !== undefined) return named;
  if (lower.startsWith(".env.")) return "config";
  const dot = lower.lastIndexOf(".");
  return dot <= 0 ? "file" : (BY_EXTENSION.get(lower.slice(dot + 1)) ?? "file");
};

export const glyphOf = (shape: Shape, name: string, open = false): Glyph => {
  if (shape === "folder") return open ? "folderOpen" : "folder";
  return shape === "file" ? fileGlyphOf(name) : shape;
};
