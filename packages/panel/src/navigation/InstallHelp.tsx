import { Share, SquarePlus, TextAlignStart } from "lucide-react";
import type { ReactNode } from "react";

import { Dialog } from "../ui/Dialog.tsx";

function Step({ at, children }: { readonly at: number; readonly children: ReactNode }) {
  return (
    <li className="flex items-center gap-3">
      <span
        aria-hidden
        className="grid size-7 shrink-0 place-items-center rounded-full bg-muted text-xs font-semibold tabular-nums"
      >
        {at}
      </span>
      <span className="min-w-0 flex-1 leading-6">{children}</span>
    </li>
  );
}

function Glyph({ children }: { readonly children: ReactNode }) {
  return (
    <span className="inline-grid size-6 place-items-center rounded-md bg-muted align-middle [&_svg]:size-4">
      {children}
    </span>
  );
}

/** iOS has no install prompt: how to add the panel to the Home Screen by hand. */
export function InstallHelp({ onClose }: { readonly onClose: () => void }) {
  return (
    <Dialog
      open
      onClose={onClose}
      title="Install alloco"
      description="Open it from your Home Screen, full screen, like any other app."
    >
      <ol className="flex flex-col gap-3 pb-1">
        <Step at={1}>
          Tap{" "}
          <Glyph>
            <Share aria-hidden />
          </Glyph>{" "}
          Share: in the{" "}
          <Glyph>
            <TextAlignStart aria-hidden />
          </Glyph>{" "}
          menu beside the address, or in the toolbar.
        </Step>
        <Step at={2}>
          Choose{" "}
          <Glyph>
            <SquarePlus aria-hidden />
          </Glyph>{" "}
          Add to Home Screen, under View More if it is not shown.
        </Step>
        <Step at={3}>Tap Add.</Step>
      </ol>
    </Dialog>
  );
}
