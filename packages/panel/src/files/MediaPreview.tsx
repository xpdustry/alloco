import type { Media } from "@alloco/contract/pure";
import { useState } from "react";

import { fileMediaHref } from "../api/files.ts";
import { Button } from "../ui/Button.tsx";
import { DataSize } from "../ui/DataSize.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Icon } from "../ui/Icons.tsx";
import { downloadAs, nameOf } from "./download.ts";

/** What the browser found once it read the file: its pixels and, for a player, its length. */
interface Measured {
  readonly width?: number;
  readonly height?: number;
  readonly seconds?: number;
}

/** Icons, textures and favicons are tiny: drawn about this large, by whole pixels, kept sharp. */
const SMALL_PIXELS = 128;
/** No smaller than this is scaled up: a quarter of {@link SMALL_PIXELS}, so at least 4×. */
const SMALL_AT_MOST = SMALL_PIXELS / 4;

const durationOf = (seconds: number) => {
  const whole = Math.round(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = String(whole % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
};

const extensionOf = (path: string) => {
  const name = nameOf(path);
  return name.slice(name.lastIndexOf(".") + 1).toUpperCase();
};

/** The file's type, then whatever the browser measured, then its size. */
function Facts({
  path,
  size,
  measured,
}: {
  readonly path: string;
  readonly size: number;
  readonly measured: Measured;
}) {
  const { width, height, seconds } = measured;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-3 text-xs text-muted-foreground tabular-nums">
      <span>{extensionOf(path)}</span>
      {width !== undefined && height !== undefined && width > 0 ? (
        <span>
          {width} × {height}
        </span>
      ) : null}
      {seconds !== undefined && Number.isFinite(seconds) ? (
        <span>{durationOf(seconds)}</span>
      ) : null}
      <DataSize bytes={size} />
    </span>
  );
}

function Picture({
  src,
  name,
  onMeasured,
  onFailed,
}: {
  readonly src: string;
  readonly name: string;
  readonly onMeasured: (measured: Measured) => void;
  readonly onFailed: () => void;
}) {
  const [natural, setNatural] = useState<Measured | null>(null);
  const longest = Math.max(natural?.width ?? 0, natural?.height ?? 0);
  const scale = longest > 0 && longest <= SMALL_AT_MOST ? Math.floor(SMALL_PIXELS / longest) : 1;
  return (
    <div className="relative min-h-48 flex-1 overflow-hidden checkerboard">
      <div className="absolute inset-4 flex items-center justify-center">
        <img
          src={src}
          alt={name}
          decoding="async"
          className="max-h-full max-w-full object-contain"
          style={
            scale === 1 || natural?.width === undefined || natural.height === undefined
              ? undefined
              : {
                  width: natural.width * scale,
                  height: natural.height * scale,
                  imageRendering: "pixelated",
                }
          }
          onLoad={(event) => {
            const measured = {
              width: event.currentTarget.naturalWidth,
              height: event.currentTarget.naturalHeight,
            };
            setNatural(measured);
            onMeasured(measured);
          }}
          onError={onFailed}
        />
      </div>
    </div>
  );
}

function Player({
  kind,
  src,
  name,
  onMeasured,
  onFailed,
}: {
  readonly kind: "video" | "audio";
  readonly src: string;
  readonly name: string;
  readonly onMeasured: (measured: Measured) => void;
  readonly onFailed: () => void;
}) {
  if (kind === "audio") {
    return (
      <div className="flex min-h-48 flex-1 flex-col items-center justify-center gap-4 p-4">
        <span className="flex size-14 items-center justify-center rounded-xl bg-muted text-muted-foreground [&_svg]:size-6">
          <Icon name="music" />
        </span>
        <p className="line-clamp-2 max-w-full text-center text-sm font-medium break-all">{name}</p>
        <audio
          src={src}
          controls
          preload="metadata"
          aria-label={name}
          className="w-full max-w-md"
          onLoadedMetadata={(event) => onMeasured({ seconds: event.currentTarget.duration })}
          onError={onFailed}
        />
      </div>
    );
  }
  return (
    <div className="relative min-h-48 flex-1 bg-black">
      <video
        src={src}
        controls
        playsInline
        preload="metadata"
        aria-label={name}
        className="absolute inset-0 m-auto max-h-full max-w-full"
        onLoadedMetadata={(event) =>
          onMeasured({
            width: event.currentTarget.videoWidth,
            height: event.currentTarget.videoHeight,
            seconds: event.currentTarget.duration,
          })
        }
        onError={onFailed}
      />
    </div>
  );
}

/**
 * An image, video or audio file shown as the browser shows it, read from the node as it is: any
 * size, never through the text editor. A file it cannot show falls back to downloading it.
 */
export function MediaPreview({
  unit,
  path,
  size,
  media,
}: {
  readonly unit: string;
  readonly path: string;
  readonly size: number;
  readonly media: Media.Media;
}) {
  const [measured, setMeasured] = useState<Measured>({});
  const [failed, setFailed] = useState(false);
  const src = fileMediaHref(unit, path);
  const name = nameOf(path);
  if (failed) {
    return (
      <DownloadState
        unit={unit}
        path={path}
        title="Cannot preview in browser"
        reason={`This browser could not ${media.kind === "image" ? "show" : "play"} the file: it may be damaged, gone, or in a format it does not support.`}
      />
    );
  }
  const onFailed = () => setFailed(true);
  return (
    <div className="flex min-h-0 flex-1 flex-col phone:min-h-60">
      {media.kind === "image" ? (
        <Picture src={src} name={name} onMeasured={setMeasured} onFailed={onFailed} />
      ) : (
        <Player
          kind={media.kind}
          src={src}
          name={name}
          onMeasured={setMeasured}
          onFailed={onFailed}
        />
      )}
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-t px-3 py-1.5 phone:pb-safe-2">
        <Facts path={path} size={size} measured={measured} />
        <Button size="toolbar" className="ml-auto" onClick={() => downloadAs(unit, path, name)}>
          <Icon name="download" />
          Download
        </Button>
      </div>
    </div>
  );
}

/** For a file the browser cannot show or edit: why, and the way to open it locally instead. */
export function DownloadState({
  unit,
  path,
  title,
  reason,
}: {
  readonly unit: string;
  readonly path: string;
  readonly title: string;
  readonly reason: string;
}) {
  return (
    <EmptyState
      icon="file"
      title={title}
      action={
        <Button size="sm" onClick={() => downloadAs(unit, path, nameOf(path))}>
          <Icon name="download" />
          Download
        </Button>
      }
    >
      {reason} Download the file to open it locally.
    </EmptyState>
  );
}
