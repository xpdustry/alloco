import { Bytes, type Files, type Ids, type Runtime } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import type { Gate } from "../api/accessGates.ts";
import { buttonLook } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";
import { Menu, type MenuEntry } from "../ui/Menu.ts";
import type { Notable } from "./fileFilters.ts";
import type { FilesPlace } from "./fileLocation.ts";
import { nameOf, parentOf } from "./filePaths.ts";
import { FilesMessage, ManagedAsking } from "./filesProtocol.ts";

type H = Html.H<FilesMessage>;

export const askedIn = (action: string, folder: string | null) =>
  FilesMessage.AskedManaged({
    asking:
      action === "keys"
        ? ManagedAsking.Keys({
            target: folder === null ? "" : `${folder.replace(/\/$/u, "")}/`,
            fixed: false,
          })
        : ManagedAsking.File({ folder }),
  });

export const ManageMenu = (h: H, { allowed, reason }: Gate, folder: string) => {
  const refused = allowed ? {} : { disabled: true, ...(reason === null ? {} : { note: reason }) };
  return Menu(h, {
    key: "manage",
    props: {
      label: "Manage in this folder",
      ghost: true,
      align: "end",
      entries: [
        { value: "managed", label: "New managed file…", icon: "filePen", ...refused },
        { value: "keys", label: "Manage keys in a file…", icon: "key", ...refused },
      ],
    },
    onEmit: { Picked: ({ value }) => askedIn(value, folder) },
    slots: { trigger: null, footer: null },
  });
};

const headed = (heading: string, entries: ReadonlyArray<MenuEntry>): ReadonlyArray<MenuEntry> =>
  entries.map((entry, at) => (at === 0 ? { ...entry, heading, separated: true } : entry));

const GROUPS = [
  { heading: "Pinned", icon: "pin", holds: ({ pinned }: Notable) => pinned },
  {
    heading: "Managed files",
    icon: "filePen",
    holds: ({ pinned, managed }: Notable) => !pinned && managed !== null,
  },
  {
    heading: "Files with managed keys",
    icon: "key",
    holds: ({ pinned, managed }: Notable) => !pinned && managed === null,
  },
] as const;

const fullness = (usage: Runtime.VolumeUsage | undefined) =>
  usage === undefined || usage.unmeasured !== undefined
    ? {}
    : {
        detail: `${Bytes.format(usage.bytesUsed)} of ${Bytes.format(usage.capBytes)}`,
        fill: usage.bytesUsed / usage.capBytes,
      };

/** Every volume and how full it is, and the pinned and managed files, which may lie outside them. */
export const PlaceMenu = (
  h: H,
  mounts: Files.FileRoots["mounts"],
  usages: ReadonlyMap<Ids.VolumeId, Runtime.VolumeUsage>,
  notables: ReadonlyArray<Notable>,
  { file, folder }: Pick<FilesPlace, "file" | "folder">,
) => {
  if (mounts.length + notables.length === 0) return [];
  const volumes = new Set(mounts.map(({ target }) => target));
  return [
    Menu(h, {
      key: "places",
      props: {
        label: "Go to a volume or file",
        look: buttonLook({ variant: "ghost", size: "toolbar-icon" }),
        attrs: { "data-compact-control": "toolbar-icon" },
        align: "start",
        popup: "w-80 max-w-[min(20rem,var(--available-width))] font-sans",
        entries: [
          ...mounts.map(({ target, volumeId, volumeName, readOnly }, at): MenuEntry => ({
            ...(at === 0 ? { heading: "Volumes" } : {}),
            value: target,
            label: target,
            note: readOnly ? `${volumeName}, read-only` : volumeName,
            ...fullness(usages.get(volumeId)),
            icon: "storage",
            current: file === null && target === folder,
          })),
          ...GROUPS.flatMap(({ heading, icon, holds }) =>
            headed(
              heading,
              notables.filter(holds).map(({ path }) => ({
                value: path,
                label: nameOf(path),
                note: parentOf(path),
                icon,
                current: path === file,
              })),
            ),
          ),
        ],
      },
      onEmit: {
        Picked: ({ value }) => FilesMessage.Opened({ path: value, folder: volumes.has(value) }),
      },
      slots: { trigger: [Icon(h, "tree")], footer: null },
    }),
  ];
};
