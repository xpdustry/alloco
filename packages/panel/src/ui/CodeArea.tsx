import { lazy, Suspense, type Ref } from "react";

import { cn } from "./cn.ts";
import type { CodeHandle } from "./CodeMirrorEditor.tsx";

const CodeMirrorEditor = lazy(() =>
  import("./CodeMirrorEditor.tsx").then((module) => ({ default: module.CodeMirrorEditor })),
);

export const isSaveShortcut = (event: {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}) =>
  event.key.toLowerCase() === "s" &&
  (event.ctrlKey || event.metaKey) &&
  !event.altKey &&
  !event.shiftKey;

const lineNumbersOf = (text: string) =>
  Array.from({ length: text.split("\n").length }, (_, index) => index + 1).join("\n");

function Loading({ text }: { readonly text: string }) {
  return (
    <div aria-busy className="flex min-h-0 flex-1 overflow-hidden">
      <pre
        aria-hidden
        className="shrink-0 border-r border-border/60 bg-(--editor-gutter) px-2.5 py-2 text-right text-muted-foreground tabular-nums select-none"
      >
        {lineNumbersOf(text)}
      </pre>
      <pre className="min-w-0 flex-1 px-2.5 py-2">{text}</pre>
    </div>
  );
}

export function CodeArea({
  id,
  describedBy,
  label,
  text,
  readOnly,
  filename,
  templated = false,
  wrap = false,
  flush = false,
  ref,
  className,
  revision,
  onChange,
}: {
  readonly id?: string;
  readonly describedBy?: string | undefined;
  readonly label: string;
  readonly text: string;
  readonly readOnly: boolean;
  readonly filename?: string | undefined;
  readonly templated?: boolean;
  readonly wrap?: boolean;
  /** Borderless editor filling a card pane: draws an inset focus ring above the opaque gutter. */
  readonly flush?: boolean;
  readonly ref?: Ref<CodeHandle> | undefined;
  readonly className?: string;
  /** Changes when the owner did not take the text the box sent: it goes back to `text`. */
  readonly revision?: number;
  readonly onChange: (text: string) => void;
}) {
  return (
    <div
      className={cn(
        "@container relative flex h-128 min-h-24 flex-col overflow-hidden editor-paper font-mono text-xs leading-4",
        flush
          ? "rounded-none border-0 after:pointer-events-none after:absolute after:inset-0 after:z-10 after:ring-ring/35 after:ring-inset focus-within:after:ring-1 forced-colors:focus-within:after:outline-2 forced-colors:focus-within:after:-outline-offset-2 forced-colors:focus-within:after:outline-ring"
          : "rounded-lg border border-input focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/35 forced-colors:focus-within:outline-2 forced-colors:focus-within:outline-ring",
        className,
      )}
    >
      <Suspense fallback={<Loading text={text} />}>
        <CodeMirrorEditor
          id={id}
          describedBy={describedBy}
          label={label}
          text={text}
          readOnly={readOnly}
          filename={filename}
          templated={templated}
          wrap={wrap}
          ref={ref}
          revision={revision}
          onChange={onChange}
        />
      </Suspense>
    </div>
  );
}
