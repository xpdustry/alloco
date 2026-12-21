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
        "h-auto flex-1 resize-none phone:min-h-fit",
        onChange === undefined
          ? "phone:[&_.cm-editor]:text-sm! phone:[&_.cm-scroller]:leading-5!"
          : "phone:[&_.cm-editor]:text-base! phone:[&_.cm-scroller]:leading-6!",
      )}
      text={text}
      readOnly={onChange === undefined}
      onChange={onChange ?? (() => undefined)}
    />
  );
}
