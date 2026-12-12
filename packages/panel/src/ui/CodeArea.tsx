import { lazy, Suspense } from "react";

import { cn } from "./cn.ts";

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
        className="shrink-0 border-r border-border/60 bg-muted/30 px-2.5 py-2 text-right text-muted-foreground tabular-nums select-none"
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
  className,
  onChange,
}: {
  readonly id?: string;
  readonly describedBy?: string | undefined;
  readonly label: string;
  readonly text: string;
  readonly readOnly: boolean;
  readonly filename?: string | undefined;
  readonly templated?: boolean;
  readonly className?: string;
  readonly onChange: (text: string) => void;
}) {
  return (
    <div
      className={cn(
        "@container relative flex h-128 min-h-24 flex-col overflow-hidden rounded-lg border border-input font-mono text-xs leading-4 focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/35 dark:bg-input/30",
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
          onChange={onChange}
        />
      </Suspense>
    </div>
  );
}
