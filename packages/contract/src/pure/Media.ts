/**
 * Files a browser shows inline, by extension: the only types the media route serves, and the ones
 * the panel previews. QuickTime (`.mov`) is left out: only some browsers play it.
 */
export type Kind = "image" | "video" | "audio";

export interface Media {
  readonly kind: Kind;
  readonly contentType: string;
}

const TYPES: ReadonlyArray<readonly [Kind, string, string]> = [
  ["image", "png", "image/png"],
  ["image", "jpg", "image/jpeg"],
  ["image", "jpeg", "image/jpeg"],
  ["image", "gif", "image/gif"],
  ["image", "webp", "image/webp"],
  ["image", "avif", "image/avif"],
  ["image", "bmp", "image/bmp"],
  ["image", "ico", "image/x-icon"],
  ["image", "svg", "image/svg+xml"],
  ["video", "mp4", "video/mp4"],
  ["video", "m4v", "video/mp4"],
  ["video", "webm", "video/webm"],
  ["video", "ogv", "video/ogg"],
  ["audio", "mp3", "audio/mpeg"],
  ["audio", "ogg", "audio/ogg"],
  ["audio", "oga", "audio/ogg"],
  ["audio", "opus", "audio/ogg"],
  ["audio", "wav", "audio/wav"],
  ["audio", "flac", "audio/flac"],
  ["audio", "m4a", "audio/mp4"],
  ["audio", "aac", "audio/aac"],
];

const BY_EXTENSION: ReadonlyMap<string, Media> = new Map(
  TYPES.map(([kind, extension, contentType]) => [extension, { kind, contentType }] as const),
);

/** The media a file name's extension says it holds, case-insensitively; `undefined` if none. */
export const of = (path: string): Media | undefined => {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? undefined : BY_EXTENSION.get(name.slice(dot + 1));
};

export const EXTENSIONS: ReadonlyArray<string> = TYPES.map(([, extension]) => extension);

/** Every type the route may answer with, each once. */
export const CONTENT_TYPES: ReadonlyArray<string> = [
  ...new Set(TYPES.map(([, , contentType]) => contentType)),
];
