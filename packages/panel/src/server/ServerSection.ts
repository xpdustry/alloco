import type { Catalog, Ids } from "@alloco/contract";
import { Component } from "effect/ui";
import type { Html } from "effect/ui/html";

import type { FilesProps } from "../files/filesProtocol.ts";
import type { ServerTab } from "../navigation/routes.ts";
import { LazyPending, preloadAll } from "../ui/LazyPending.ts";

const AccessSection = Component.lazy("AccessSection", () =>
  import("../org/AccessSection.ts").then((module) => module.AccessSection),
);
const AuditHistory = Component.lazy("AuditHistory", () =>
  import("../history/AuditHistoryScreen.ts").then((module) => module.AuditHistory),
);
const FilesPanel = Component.lazy("FilesPanel", () =>
  import("../files/FilesPanel.ts").then((module) => module.FilesPanel),
);
const ModsPanel = Component.lazy("ModsPanel", () =>
  import("../mods/ModsPanel.ts").then((module) => module.ModsPanel),
);
const UnitDomainsPanel = Component.lazy("UnitDomainsPanel", () =>
  import("../unit-sections/UnitDomainsPanel.ts").then((module) => module.UnitDomainsPanel),
);
const UnitPortsPanel = Component.lazy("UnitPortsPanel", () =>
  import("../unit-sections/UnitPortsPanel.ts").then((module) => module.UnitPortsPanel),
);
const UnitRequestsPanel = Component.lazy("UnitRequestsPanel", () =>
  import("../unit-sections/UnitRequestsPanel.ts").then((module) => module.UnitRequestsPanel),
);
const UnitSettingsPanel = Component.lazy("UnitSettingsPanel", () =>
  import("../unit-sections/UnitSettingsPanel.ts").then((module) => module.UnitSettingsPanel),
);
const UnitVariablesPanel = Component.lazy("UnitVariablesPanel", () =>
  import("../unit-sections/UnitVariablesPanel.ts").then((module) => module.UnitVariablesPanel),
);
const VolumesPanel = Component.lazy("VolumesPanel", () =>
  import("../volumes/VolumesPanel.ts").then((module) => module.VolumesPanel),
);
const VolumeBackupsPanel = Component.lazy("VolumeBackupsPanel", () =>
  import("../backups/VolumeBackupsPanel.ts").then((module) => module.VolumeBackupsPanel),
);

const LOADS: { readonly [Tab in ServerTab]?: ReadonlyArray<Component.Lazy.Any> } = {
  files: [FilesPanel],
  backups: [VolumeBackupsPanel],
  variables: [UnitVariablesPanel],
  volumes: [VolumesPanel],
  settings: [UnitSettingsPanel],
  network: [UnitPortsPanel, UnitDomainsPanel, UnitRequestsPanel],
  access: [AccessSection],
  history: [AuditHistory],
};

export const preloadServerSection = (tab: ServerTab) => preloadAll(LOADS[tab]);

/** Every section of a server but the overview and the console, each loaded when it opens. */
export const ServerSection = <M>(
  h: Html.H<M>,
  options: {
    readonly tab: Exclude<ServerTab, "overview" | "console">;
    readonly unit: Pick<Catalog.Unit, "id" | "projectId">;
    readonly orgId: Ids.OrgId;
    readonly files: Omit<FilesProps, "unitId" | "projectId">;
  },
) => {
  const { tab, unit, orgId, files } = options;
  const { id: unitId, projectId } = unit;
  const props = { unitId };
  const fallback = (result: Component.Lazy.Result) => LazyPending(h, result);
  const sections = {
    files: () => [
      FilesPanel(h, { key: "files", props: { ...props, projectId, ...files }, fallback }),
    ],
    mods: () => [ModsPanel(h, { key: "mods", props, fallback })],
    backups: () => [
      VolumeBackupsPanel(h, {
        key: "backups",
        props: { organisationId: orgId, projectId, unitId },
        fallback,
      }),
    ],
    variables: () => [
      UnitVariablesPanel(h, {
        key: "variables",
        props: { owner: { kind: "unit", id: unitId } },
        fallback,
      }),
    ],
    volumes: () => [
      VolumesPanel(h, { key: "volumes", props: { orgId, projectId, unitId }, fallback }),
    ],
    settings: () => [UnitSettingsPanel(h, { key: "settings", props, fallback })],
    network: () => [
      UnitPortsPanel(h, { key: "ports", props, fallback }),
      UnitDomainsPanel(h, { key: "domains", props, fallback }),
      UnitRequestsPanel(h, {
        key: "requests",
        props,
        fallback: (result) => LazyPending(h, result, true),
      }),
    ],
    access: () => [
      AccessSection(h, {
        key: "access",
        props: { target: { kind: "unit", org: orgId, project: projectId, unit: unitId } },
        fallback,
      }),
    ],
    history: () => [
      AuditHistory(h, {
        key: "history",
        props: { scope: `unit:${unitId}`, extra: "runs" },
        fallback,
      }),
    ],
  } as const;
  return h.div
    .key(tab)
    .class(
      tab === "files" ? "contents" : "@container flex min-w-0 flex-1 flex-col gap-7 phone:gap-6",
    )
    .children(sections[tab]());
};
