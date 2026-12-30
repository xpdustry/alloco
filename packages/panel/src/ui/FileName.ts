import type { Html } from "effect/ui/html";

/** Splits a long name before its extension, which says what kind of file it is. */
const splitFileName = (name: string) => {
  const dot = name.length > 16 ? name.lastIndexOf(".") : -1;
  const end = dot > 4 && name.slice(dot - 4, dot) === ".tar" ? dot - 4 : dot;
  const split = end > 0 && name.length - end <= Math.min(12, end) ? end : name.length;
  return [name.slice(0, split), name.slice(split)] as const;
};

/** Truncates a name while its extension stays in view. */
export const FileName = <M>(h: Html.H<M>, name: string, folder = false) => {
  const [start, extension] = folder ? [name, ""] : splitFileName(name);
  return h.span
    .class("flex min-w-0")
    .children(
      h.span.class("truncate").children(start),
      extension === "" ? null : h.span.class("max-w-1/2 shrink-0 truncate").children(extension),
    );
};

/** Mutes the folders of a path, which alone give way to its name. `stacked` puts them above it. */
export const PathName = <M>(h: Html.H<M>, path: string, layout: "line" | "stacked") => {
  const name = path.slice(path.lastIndexOf("/") + 1) || path;
  return h.span
    .class("flex min-w-0", layout === "stacked" && "flex-col")
    .children(
      h.span
        .class("min-w-0 truncate text-muted-foreground", layout === "stacked" && "text-2xs")
        .children(path.slice(0, -name.length)),
      h.span
        .class("max-w-full min-w-0 shrink-0")
        .attr("data-slot", "file-name")
        .children(FileName(h, name)),
    );
};
