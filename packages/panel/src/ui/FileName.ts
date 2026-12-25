import type { Html } from "effect/ui/html";

/** Splits a long name before its extension, which says what kind of file it is. */
export const splitFileName = (name: string) => {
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
