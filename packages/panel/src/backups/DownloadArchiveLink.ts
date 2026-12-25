import type { Ids } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.ts";
import { archiveHref } from "./backupWording.ts";

/** The browser streams the archive to disk, so its size does not have to fit in memory. */
export const DownloadArchiveLink = <M>(
  h: Html.H<M>,
  options: { readonly backupId: Ids.BackupId; readonly label: string; readonly compact?: boolean },
) =>
  h.a
    .class(
      cn(
        "touch-target relative inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-transparent text-sm font-medium focus-ring pointer-coarse:h-11",
        "bg-primary px-2.5 text-primary-foreground hover:bg-primary/80",
      ),
    )
    .attrs({ href: archiveHref(options.backupId), download: "", "aria-label": options.label })
    .children(Icon(h, "download"), "Download archive");
