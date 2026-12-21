import { lazy, Suspense, type Ref } from "react";

import { cn } from "./cn.ts";
import type { CodeHandle, EditSteps } from "./CodeMirrorEditor.tsx";
import type { CodeWindow } from "./codeWindow.ts";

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

/** Lines the placeholder shows while the editor loads: a whole 8 MiB file would stall layout. */
export const PLACEHOLDER_LINES = 200;
/** Characters it shows of a file made of very long lines. */
const PLACEHOLDER_CHARS = 32 * 1024;

/** The first lines of `text`, as the placeholder shows them, and how many lines that is. */
export const placeholderOf = (text: string) => {
  let end = -1;
  let lines = 1;
  while (lines < PLACEHOLDER_LINES) {
    const next = text.indexOf("\n", end + 1);
    if (next === -1 || next >= PLACEHOLDER_CHARS) break;
    end = next;
    lines += 1;
  }
  const last = text.indexOf("\n", end + 1);
  const cut = Math.min(last === -1 ? text.length : last, PLACEHOLDER_CHARS);
  return { text: text.slice(0, cut), lines };
};

function Loading({ text }: { readonly text: string }) {
  const shown = placeholderOf(text);
  return (
    <div aria-busy className="flex min-h-0 flex-1 overflow-hidden">
      <pre
        aria-hidden
        className="shrink-0 border-r border-border/60 bg-(--editor-gutter) px-2.5 py-2 text-right text-muted-foreground tabular-nums select-none"
      >
        {Array.from({ length: shown.lines }, (_, index) => index + 1).join("\n")}
      </pre>
      <pre className="min-w-0 flex-1 px-2.5 py-2">{shown.text}</pre>
    </div>
  );
}

/** Most editors show a whole text: they have no window to page. */
const ignoreWindow = () => undefined;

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
  onWindow,
  onSteps,
}: {
  readonly id?: string;
  readonly describedBy?: string | undefined;
  readonly label: string;
  readonly text: string;
  readonly readOnly: boolean;
  readonly filename?: string | undefined;
  /** Marks the `{{NAME}}` variables of a managed file. Any other text is literal. */
  readonly templated?: boolean;
  readonly wrap?: boolean;
  /** Borderless editor filling a card pane: draws an inset focus ring above the opaque gutter, but on a phone, where it fills the screen and the caret says enough. */
  readonly flush?: boolean;
  readonly ref?: Ref<CodeHandle> | undefined;
  readonly className?: string;
  /** Changes when the owner did not take the text the box sent: it goes back to `text`. */
  readonly revision?: number;
  readonly onChange: (text: string) => void;
  /** For a viewer paging a larger file through the editor: see `codeWindow.ts`. */
  readonly onWindow?: ((window: CodeWindow | null) => void) | undefined;
  readonly onSteps?: ((steps: EditSteps) => void) | undefined;
}) {
  return (
    <div
      className={cn(
        // Clipped, not hidden: a find bar sticks to the page that scrolls the editor on phones.
        "@container relative flex h-128 min-h-24 flex-col overflow-hidden editor-paper font-mono text-xs leading-4 phone:overflow-clip",
        flush
          ? "rounded-none border-0 after:pointer-events-none after:absolute after:inset-0 after:z-10 after:ring-ring/35 after:ring-inset forced-colors:focus-within:after:outline-2 forced-colors:focus-within:after:-outline-offset-2 forced-colors:focus-within:after:outline-ring desk:focus-within:after:ring-1"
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
          onWindow={onWindow ?? ignoreWindow}
          onSteps={onSteps}
        />
      </Suspense>
    </div>
  );
}
