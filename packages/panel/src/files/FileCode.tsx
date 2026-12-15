import { cn } from "../ui/cn.ts";
import { CodeArea } from "../ui/CodeArea.tsx";
import type { CodeView } from "./FileMenu.tsx";

export function FileCode({
  path,
  text,
  view,
  templated = false,
  onChange,
}: {
  readonly path: string;
  readonly text: string;
  readonly view: CodeView;
  readonly templated?: boolean;
  readonly onChange?: ((text: string) => void) | undefined;
}) {
  return (
    <CodeArea
      key={path}
      label={`Contents of ${path}`}
      filename={path}
      templated={templated}
      wrap={view.wrap}
      flush
      ref={view.ref}
      className={cn(
        "h-auto flex-1 resize-none max-md:min-h-fit",
        onChange === undefined
          ? "max-md:[&_.cm-editor]:text-sm! max-md:[&_.cm-scroller]:leading-5!"
          : "max-md:[&_.cm-editor]:text-base! max-md:[&_.cm-scroller]:leading-6!",
      )}
      text={text}
      readOnly={onChange === undefined}
      onChange={onChange ?? (() => undefined)}
    />
  );
}
