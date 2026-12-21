import { useId, useRef, useState, type CSSProperties, type ReactNode } from "react";

import { useShell } from "../navigation/shell.ts";
import { cn } from "../ui/cn.ts";
import { useSavedLength } from "../ui/useFlag.ts";
import { useWidth } from "../ui/useWidth.ts";

/** In pixels. The narrowest two fill the 36rem the split starts at, so there is always a width. */
const TREE_MIN = 224;
const TREE_MAX = 640;
const PANE_MIN = 352;
const STEP = 16;

const between = (width: number, max: number) => Math.min(max, Math.max(TREE_MIN, width));

/** CSS holds the limits too: a shrinking window never paints a frame with the pane squeezed. */
const styleOf = (
  width: number | null,
): (CSSProperties & Record<"--explorer-width", string>) | undefined =>
  width === null
    ? undefined
    : {
        "--explorer-width": `clamp(${TREE_MIN}px, ${between(width, TREE_MAX)}px, max(${TREE_MIN}px, 100cqi - ${PANE_MIN}px))`,
      };

/**
 * The file tree beside the pane, and the edge between them to drag. The width being dragged stays in
 * here, so a move draws the tree and the pane at their new size without rendering either again.
 */
export function ExplorerSplit({
  state,
  className,
  tree,
  children,
}: {
  readonly state: "open" | "closed";
  readonly className: string | undefined;
  readonly tree: ReactNode;
  readonly children: ReactNode;
}) {
  const id = useId();
  const phone = useShell() === "phone";
  const [saved, save] = useSavedLength("alloco_files_tree_width");
  const [dragged, setDragged] = useState<number | null>(null);
  const grab = useRef<{
    readonly pointer: number;
    readonly x: number;
    readonly width: number;
  } | null>(null);
  const row = useWidth();
  const inner = useWidth();
  const max = between(row.width - PANE_MIN, TREE_MAX);
  // Without room for both, or without the tree, there is no edge left to hold.
  const split = !phone && state === "open" && row.width >= TREE_MIN + PANE_MIN;
  if (!split && dragged !== null) setDragged(null);
  const chosen = dragged ?? saved;
  // Until someone picks a width, the stylesheet does.
  const width = chosen === null ? inner.width : between(chosen, max);
  const stepTo: Readonly<Record<string, number>> = {
    ArrowLeft: width - STEP,
    ArrowRight: width + STEP,
    Home: TREE_MIN,
    End: max,
  };
  const release = () => {
    grab.current = null;
    setDragged(null);
  };
  return (
    <div ref={row.ref} className="flex min-h-0 min-w-0 flex-1 flex-row overflow-hidden">
      <div
        id={id}
        data-state={state}
        style={styleOf(chosen)}
        className={cn(
          "files-explorer flex min-h-0 min-w-0 flex-col @max-xl/files:flex-1 @xl/files:flex-none @xl/files:flex-row @xl/files:justify-end",
          className,
        )}
      >
        <div
          ref={inner.ref}
          data-slot="explorer-inner"
          className="flex min-h-0 min-w-0 flex-col @max-xl/files:flex-1 @xl/files:flex-none @xl/files:border-r"
        >
          {tree}
        </div>
      </div>
      {phone || state === "closed" ? null : (
        <div
          role="separator"
          tabIndex={0}
          aria-label="Resize explorer"
          aria-orientation="vertical"
          aria-controls={id}
          aria-valuemin={TREE_MIN}
          aria-valuemax={max}
          aria-valuenow={Math.round(width)}
          aria-valuetext={`${Math.round(width)} pixels`}
          data-dragging={dragged === null ? undefined : ""}
          className="explorer-edge @max-xl/files:hidden"
          onPointerDown={(event) => {
            if (event.button !== 0 || !event.isPrimary) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            grab.current = { pointer: event.pointerId, x: event.clientX, width };
          }}
          onPointerMove={(event) => {
            const from = grab.current;
            if (!split || from?.pointer !== event.pointerId) return;
            const next = between(from.width + event.clientX - from.x, max);
            if (dragged !== null || next !== from.width) setDragged(next);
          }}
          onPointerUp={(event) => {
            if (grab.current?.pointer !== event.pointerId) return;
            if (dragged !== null) save(dragged);
            release();
          }}
          // Taken by the system before it was let go: the edge goes back to where it was.
          onLostPointerCapture={(event) => {
            if (grab.current?.pointer === event.pointerId) release();
          }}
          onDoubleClick={() => save(null)}
          onKeyDown={(event) => {
            const next = stepTo[event.key];
            if (next === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
            event.preventDefault();
            save(between(next, max));
          }}
        />
      )}
      {children}
    </div>
  );
}
