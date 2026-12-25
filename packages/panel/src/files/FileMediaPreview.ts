import { Bytes, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { Button } from "../ui/Button.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Icon } from "../ui/Icons.ts";
import { DownloadFiles, mediaHref } from "./fileDownloads.ts";
import { nameOf } from "./filePaths.ts";

const SMALL_PIXELS = 128;
const SMALL_AT_MOST = SMALL_PIXELS / 4;

const Measured = Schema.Struct({
  width: Schema.Finite,
  height: Schema.Finite,
  seconds: Schema.NullOr(Schema.Finite),
});
type Measured = typeof Measured.Type;

const PreviewMessage = UiSchema.TaggedEnum({
  Loaded: { measured: Measured },
  FailedLoad: {},
  ClickedDownload: {},
});
type PreviewMessage = typeof PreviewMessage.Type;

const measuredOf = (node: HTMLElement): Measured | null => {
  if (node instanceof HTMLImageElement)
    return node.complete && node.naturalWidth > 0
      ? { width: node.naturalWidth, height: node.naturalHeight, seconds: null }
      : null;
  if (!(node instanceof HTMLMediaElement) || node.readyState < node.HAVE_METADATA) return null;
  const seconds = Number.isFinite(node.duration) ? node.duration : null;
  return node instanceof HTMLVideoElement
    ? { width: node.videoWidth, height: node.videoHeight, seconds }
    : { width: 0, height: 0, seconds };
};

const WatchMedia = Mount.makeStream("WatchMedia", {}, (node: HTMLElement) =>
  Stream.callback<PreviewMessage>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const tell = () => {
          const measured = measuredOf(node);
          if (measured !== null) Queue.offerUnsafe(queue, PreviewMessage.Loaded({ measured }));
        };
        const fail = () => Queue.offerUnsafe(queue, PreviewMessage.FailedLoad());
        node.addEventListener("load", tell);
        node.addEventListener("loadedmetadata", tell);
        node.addEventListener("error", fail);
        tell();
        return { tell, fail };
      }),
      ({ tell, fail }) =>
        Effect.sync(() => {
          node.removeEventListener("load", tell);
          node.removeEventListener("loadedmetadata", tell);
          node.removeEventListener("error", fail);
        }),
    ),
  ),
);

export const describeDuration = (seconds: number) => {
  const whole = Math.round(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = `${whole % 60}`.padStart(2, "0");
  return hours > 0 ? `${hours}:${`${minutes}`.padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
};

export const pixelScale = ({ width, height }: Pick<Measured, "width" | "height">) => {
  const longest = Math.max(width, height);
  return longest > 0 && longest <= SMALL_AT_MOST ? Math.floor(SMALL_PIXELS / longest) : 1;
};

export const DownloadInstead = <M>(
  h: Html.H<M>,
  options: { readonly title: string; readonly reason: string; readonly onDownload: M },
) =>
  EmptyState(h, {
    icon: "file",
    title: options.title,
    description: `${options.reason} Download the file to open it locally.`,
    className: "py-16",
    action: [
      Button(h, {
        size: "sm",
        onPress: options.onDownload,
        children: [Icon(h, "arrowDown"), "Download"],
      }),
    ],
  });

const Kind = Schema.Literals(["image", "video", "audio"]);

interface MediaView {
  readonly src: string;
  readonly name: string;
  readonly measured: Measured | null;
}

const ImageView = (h: Html.H<PreviewMessage>, { src, name, measured }: MediaView) => {
  const scale = measured === null ? 1 : pixelScale(measured);
  return h.div.class("relative min-h-48 flex-1 overflow-hidden checkerboard").children(
    h.div.class("absolute inset-4 flex items-center justify-center").children(
      h.img
        .class("max-h-full max-w-full object-contain")
        .attrs({ src, alt: name, decoding: "async" })
        .style(
          scale === 1 || measured === null
            ? {}
            : {
                width: `${measured.width * scale}px`,
                height: `${measured.height * scale}px`,
                imageRendering: "pixelated",
              },
        )
        .onMount(WatchMedia()),
    ),
  );
};

const VideoView = (h: Html.H<PreviewMessage>, { src, name }: MediaView) =>
  h.div
    .class("relative min-h-48 flex-1 bg-black")
    .children(
      h.video
        .class("absolute inset-0 m-auto max-h-full max-w-full")
        .attrs({ src, controls: "", playsinline: "", preload: "metadata", "aria-label": name })
        .onMount(WatchMedia()),
    );

const AudioView = (h: Html.H<PreviewMessage>, { src, name }: MediaView) =>
  h.div
    .class("flex min-h-48 flex-1 flex-col items-center justify-center gap-4 p-4")
    .children(
      h.span
        .class("flex size-14 items-center justify-center rounded-xl bg-muted text-muted-foreground")
        .children(Icon(h, "music", "size-6")),
      h.audio
        .class("w-full max-w-md")
        .attrs({ src, controls: "", preload: "metadata", "aria-label": name })
        .onMount(WatchMedia()),
    );

const VIEWS = { image: ImageView, video: VideoView, audio: AudioView } as const;

export const FileMediaPreview = Html.component({
  name: "FileMediaPreview",
  props: Schema.Struct({
    unitId: Ids.UnitId,
    path: Schema.String,
    size: Schema.NullOr(Schema.Finite),
    kind: Kind,
  }),
  model: Schema.Struct({ measured: Schema.NullOr(Measured), failed: Schema.Boolean }),
  message: PreviewMessage,
}).make({
  init: () => ({ measured: null, failed: false }),
  update: {
    Loaded: ($, { measured }) => $.evolve({ measured }),
    FailedLoad: ($) => $.evolve({ failed: true }),
    ClickedDownload: ($) =>
      $.run(DownloadFiles.make({ unitId: $.props.unitId, paths: [$.props.path] })),
  },
  view: (h, { measured, failed }) => {
    const { unitId, path, size, kind } = h.props;
    const name = nameOf(path);
    if (failed)
      return DownloadInstead(h, {
        title: "Cannot preview in browser",
        reason: `This browser could not ${kind === "image" ? "show" : "play"} the file. It may be damaged, gone, or in a format it does not support.`,
        onDownload: PreviewMessage.ClickedDownload(),
      });
    const facts = [
      name.slice(name.lastIndexOf(".") + 1).toUpperCase(),
      measured !== null && measured.width > 0 ? `${measured.width} × ${measured.height}` : null,
      measured === null || measured.seconds === null ? null : describeDuration(measured.seconds),
      size === null ? null : Bytes.format(size),
    ];
    return h.div.class("flex min-h-0 flex-1 flex-col").children(
      VIEWS[kind](h, { src: mediaHref(unitId, path), name, measured }),
      h.div
        .class(
          "flex min-h-11 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t px-3 py-1.5 phone:pb-safe-2",
        )
        .children(
          facts
            .filter((fact) => fact !== null)
            .map((fact) =>
              h.span.key(fact).class("text-xs text-muted-foreground tabular-nums").children(fact),
            ),
          Button(h, {
            size: "toolbar",
            className: "ml-auto",
            onPress: PreviewMessage.ClickedDownload(),
            children: [Icon(h, "arrowDown"), "Download"],
          }),
        ),
    );
  },
});
