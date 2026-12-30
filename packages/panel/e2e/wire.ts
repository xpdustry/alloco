import type {
  Access,
  Alerts,
  Backups,
  Builds,
  Catalog,
  Gateway,
  History,
  Runtime,
  System,
} from "@alloco/contract";

type Editable<T> = T extends string | number | boolean | null | undefined
  ? T
  : T extends ReadonlyArray<infer Item>
    ? Array<Editable<Item>>
    : { -readonly [Key in keyof T]: Editable<T[Key]> };

type Wire<S extends { readonly Encoded: unknown }> = Editable<S["Encoded"]>;

export interface Schemas {
  AgentToken: Wire<typeof Access.AgentToken>;
  Backup: Wire<typeof Backups.Backup>;
  Notifications: Wire<typeof Alerts.Notifications>;
  Build: Wire<typeof Builds.Build>;
  DomainList: Wire<typeof Gateway.DomainList>;
  Fleet: Wire<typeof Catalog.Fleet>;
  HistoryEntry: Wire<typeof History.HistoryEntry>;
  InviteCreated: Wire<typeof Access.InviteCreated>;
  InviteList: Wire<typeof Access.InviteList>;
  ManagedFileList: Wire<typeof Runtime.ManagedFileList>;
  NodeHealthSnapshot: Wire<typeof Catalog.NodeHealthSnapshot>;
  NodeSettings: Wire<typeof System.NodeSettings>;
  OffsiteBackups: Wire<typeof System.OffsiteBackups>;
  Operation: Wire<typeof Runtime.Operation>;
  Person: Wire<typeof System.Person>;
  PortList: Wire<typeof Catalog.PortList>;
  Project: Wire<typeof Catalog.Project>;
  Recipe: Wire<typeof Catalog.Recipe>;
  Role: Wire<typeof Access.Role>;
  RunLogs: Wire<typeof Runtime.RunLogs>;
  SystemUpdateStatus: Wire<typeof System.SystemUpdateStatus>;
  Unit: Wire<typeof Catalog.Unit>;
  UnitList: Wire<typeof Catalog.UnitList>;
  UnitRun: Wire<typeof Runtime.UnitRun>;
  UnitRunList: Wire<typeof Runtime.UnitRunList>;
  VolumeList: Wire<typeof Runtime.VolumeList>;
}
