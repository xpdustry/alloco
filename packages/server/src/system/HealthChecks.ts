/** What Node › Health says of each thing the node probed. */
import { BUILDER_IMAGE, Bytes, type Catalog } from "@alloco/contract";
import * as ByHand from "@alloco/runtime/engine/ByHand.ts";
import type { EngineInfo } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import {
  hasPublicIpv6,
  type NodeProbe as HostProbe,
  type Route,
} from "@alloco/runtime/host/HostResults.ts";
import { bridgePrefixOf } from "@alloco/runtime/net/NetworkInterfaceNames.ts";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Num from "effect/Number";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import type { Probe } from "#builds/BuildKit.ts";
import * as AddressPool from "#catalog/AddressPool.ts";
import { lacksModule, type State as CrowdSecState } from "#domains/CrowdSec.ts";
import type * as GatewayPorts from "#domains/GatewayPorts.ts";
import { belowReserve, reserveOf } from "#storage/DiskRoom.ts";

import * as InstallSettings from "./InstallSettings.ts";
import type { NodeContainer } from "./NodeContainer.ts";
import type { State } from "./OffsiteBackups.ts";
import type * as OwnedObjects from "./OwnedObjects.ts";
import type { UpdateRecord } from "./UpdateRecord.ts";

export type Check = Omit<Catalog.NodeHealthCheck, "ranAt">;

const say = (...lines: ReadonlyArray<string>) => Arr.map(lines, (text) => ({ text }));
const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const CGROUP_CONTROLLERS = ["cpu", "memory", "pids"] as const;

export const missingControllers = (cgroup: HostProbe["cgroup"]) =>
  Arr.filter(CGROUP_CONTROLLERS, (controller) => cgroup.version !== "2" || !cgroup[controller]);

/** A check that has nothing to say but `found`. */
const passed = (id: string, title: string, found: string, effect: string): Check => ({
  id,
  status: "pass",
  title,
  found,
  effect,
  fix: null,
});

export const cgroupV2 = ({ cgroup }: Pick<HostProbe, "cgroup">): Check => {
  const missing = missingControllers(cgroup);
  if (missing.length === 0) {
    return passed(
      "cgroup-v2",
      "Server limits",
      "cgroup v2 with cpu, memory and pids",
      "Every server runs with its CPU, memory and process limits enforced.",
    );
  }
  return {
    id: "cgroup-v2",
    status: "degraded",
    title: "The host cannot limit servers",
    found:
      cgroup.version === "2"
        ? `cgroup v2, missing ${Arr.join(missing, ", ")}`
        : `cgroup ${cgroup.version}`,
    effect: "Servers that need a missing controller's limit are refused, and its graphs are off.",
    fix: say(
      "Take cgroup_disable off the host's kernel command line, and boot it with only cgroup v2 (systemd.unified_cgroup_hierarchy=1 with systemd).",
    ),
  };
};

export const diskActivity = ({ cgroup }: Pick<HostProbe, "cgroup">): Check =>
  cgroup.io
    ? passed(
        "cgroup-io",
        "Disk activity graphs",
        "io controller enabled",
        "Disk read and write graphs work.",
      )
    : {
        id: "cgroup-io",
        status: "report",
        title: "Disk activity graphs are off",
        found: "no io controller",
        effect: "Servers run normally, without disk read and write graphs.",
        fix: say("Boot the host with only cgroup v2, on a kernel with the io controller."),
      };

export const lsm = (probe: Pick<HostProbe, "lsm">, info: Pick<EngineInfo, "lsm">): Check => {
  const found = `${probe.lsm.detail}; the engine applies ${info.lsm === "none" ? "no LSM" : info.lsm}`;
  const title = "Container hardening";
  if (info.lsm === "apparmor") {
    return passed("lsm", title, found, "Containers run confined by Alloco's AppArmor profile.");
  }
  return {
    id: "lsm",
    status: "degraded",
    title: `${title} is reduced`,
    found,
    effect: "Alloco's AppArmor profile does not confine containers.",
    // AppArmor loads profiles through securityfs, which Alpine does not always mount.
    fix:
      probe.lsm.kind === "apparmor"
        ? [
            {
              text: "Alloco needs securityfs to load AppArmor profiles. Mount it, add it to /etc/fstab, then restart Alloco:",
            },
            { command: "mount -t securityfs securityfs /sys/kernel/security" },
          ]
        : say("Install and enable AppArmor, then restart Alloco."),
  };
};

export const hostFirewall = (
  { ipv6 }: Pick<HostProbe, "ipv6">,
  { forwardingRefused }: Pick<EngineInfo, "forwardingRefused">,
): Check => {
  // Without IPv6 on the host, servers do not get it, whatever its firewall says.
  const refused = Arr.filter(
    forwardingRefused,
    (family) => family === "IPv4" || hasPublicIpv6(ipv6),
  );
  if (refused.length === 0) {
    return passed(
      "host-firewall",
      "Host firewall",
      "No rule in the iptables FORWARD chain refuses all traffic",
      "Servers reach the network. The host's own bans also cover their published ports.",
    );
  }
  const families = Arr.join(refused, " and ");
  return {
    id: "host-firewall",
    status: "degraded",
    title: "The host's firewall blocks servers",
    found: `A rule in the iptables FORWARD chain refuses all ${families} traffic before Alloco's rules`,
    effect: `Servers cannot reach the network over ${families}, and nobody can reach their published ports over ${families}.`,
    fix: [
      {
        text: `Remove the REJECT or DROP rule without conditions from the ${families} FORWARD chain. To keep refusing other traffic, set the chain's policy to DROP. With ufw:`,
      },
      { command: "ufw default deny routed" },
    ],
  };
};

/** `inconclusive` when the probe could not run or say, which keeps the last verdict. */
export interface SeccompGuardVerdict {
  readonly outcome: "passed" | "failed" | "inconclusive";
  readonly found: string;
}

/** Only an engine that filters system calls keeps a server from lifting its own quota. */
export const projectQuotas = (
  { projectQuota: { supported, detail } }: Pick<HostProbe, "projectQuota">,
  allowed: Option.Option<boolean>,
  seccomp: SeccompGuardVerdict,
): Check => {
  if (Option.getOrElse(allowed, () => false)) {
    return passed(
      "project-quotas",
      "Disk limits",
      detail,
      "Disk limits are enforced by the kernel, Git builds' included.",
    );
  }
  return {
    id: "project-quotas",
    status: "degraded",
    title: "Disk limits are not enforced",
    found: supported ? `${detail}, but ${seccomp.found}` : detail,
    effect:
      supported && Option.isNone(allowed)
        ? "Preparing a new volume or a Git build's disk fails until the probe answers."
        : "Alloco measures disk use instead, and stops servers over their limit. Git builds have no limit.",
    fix: say(
      supported
        ? "Check that containerd runs containers from Alloco's image, with a runc built with libseccomp on a kernel with seccomp. Then check again."
        : "Put the volumes directory on ext4 (-O project,quota, mounted prjquota) or XFS (pquota), kernel 5.14 or later.",
    ),
  };
};

export const builder = ({ usable, detail }: Probe): Check =>
  usable
    ? passed("builder", "Git builds", detail, "Git builds can run in rootless BuildKit.")
    : {
        id: "builder",
        status: "degraded",
        title: "Git builds are off",
        found: detail,
        effect: "Servers that run an image are not affected.",
        fix: say(
          `Set ALLOCO_BUILDER_IMAGE to a rootless BuildKit image (${BUILDER_IMAGE}), and let unprivileged processes create user namespaces on the host.`,
        ),
      };

export const gatewayPorts = (
  { portsFree }: Pick<HostProbe, "portsFree">,
  { httpPort, httpsPort }: GatewayPorts.GatewayPorts,
  serving: boolean,
): Check => {
  const both = `${httpPort} and ${httpsPort}`;
  const taken = Arr.join(
    [...(portsFree.http ? [] : [httpPort]), ...(portsFree.https ? [] : [httpsPort])].map(String),
    " and ",
  );
  if (taken === "" || serving) {
    return passed(
      "gateway-ports",
      `Ports ${both}`,
      taken === "" ? `${both} are free` : `${taken} bound by Alloco's gateway`,
      "The gateway can serve domains.",
    );
  }
  return {
    id: "gateway-ports",
    status: "degraded",
    title: "Another program uses the gateway's ports",
    found: `${taken} in use, and Alloco's gateway is not serving`,
    effect: "No domain can be reached.",
    fix: [
      { text: "Stop the program that uses the port, then sync the gateway. Find it on the host:" },
      { command: "ss -ltnp" },
    ],
  };
};

/** Default routes: `/0`, or as VPNs split it to come first, both `/1` halves on one interface. */
const isDefaultRoute = ({ destination, device }: Route, routes: ReadonlyArray<Route>) =>
  destination.endsWith("/0") ||
  (destination.endsWith("/1") &&
    ["0.0.0.0/1", "128.0.0.0/1"].every((half) =>
      routes.some((route) => route.device === device && route.destination === half),
    ));

/** Whether another network of the host has addresses that projects may get. */
export const addressPool = (
  pool: AddressPool.Pool,
  { routes }: Pick<HostProbe, "routes">,
  installation: string,
  alloco: string,
): Check => {
  const cidr = AddressPool.format(pool);
  const networks = Arr.filter(routes, (route) => !isDefaultRoute(route, routes));
  const clashing = Arr.filter(
    networks,
    ({ destination, device }) =>
      !device.startsWith(bridgePrefixOf(installation)) && AddressPool.overlaps(cidr, destination),
  );
  if (clashing.length === 0) {
    return passed(
      "address-pool",
      "Project networks",
      `${cidr}, which no other network on this host uses`,
      "Project networks hide nothing the host reaches.",
    );
  }
  const taken = [cidr, ...Arr.map(networks, ({ destination }) => destination)];
  const named = Arr.map(clashing, ({ destination, device }) => `${destination} on ${device}`);
  return {
    id: "address-pool",
    status: "degraded",
    title: "Project networks overlap another network",
    found: `${cidr} overlaps ${Arr.join(named, ", ")}`,
    effect: "A project whose subnet falls in the overlap cannot reach those addresses.",
    fix: Option.match(AddressPool.firstFree(taken), {
      onNone: () => say("Free a private /16 on this host, then give it to new projects."),
      onSome: (free) => [
        {
          text: "Give new projects a free range. Existing projects keep their networks, and Alloco restarts. Run this on the host, with the --root, --name and --socket of this node, if it has any:",
        },
        {
          command: `${alloco} install --reconfigure --address-pool ${AddressPool.format(free)}`,
        },
      ],
    }),
  };
};

/** Files that hold secrets are only ever in memory: a server that needs one does not start. */
export const managedFiles = (directory: string, inMemory: boolean | null): Check => {
  const id = "managed-files-memory";
  if (inMemory === true) {
    const effect = "Alloco keeps secret files outside volumes off every disk.";
    return passed(id, "Secret files in memory", `${directory} is in memory`, effect);
  }
  return inMemory === null
    ? {
        id,
        status: "report",
        title: "Secret files could not be checked",
        found: `${directory} could not be read`,
        effect: "Alloco cannot tell whether secret files would be written to a disk.",
        fix: say("Check that the node binds this directory."),
      }
    : {
        id,
        status: "degraded",
        title: "Secret files would be written to a disk",
        found: `${directory} is on a disk`,
        effect: "Servers cannot start if a managed file outside a volume contains a secret.",
        fix: say(
          "Mount a tmpfs at the managed directory on the host. Then recreate the node's container.",
        ),
      };
};

/** Whether containerd starts Alloco again after a crash or a reboot. */
export const automaticRestart = (
  { name, restartPolicy, watched }: NodeContainer,
  alloco: string,
): Check => {
  const isAlways = restartPolicy === "always";
  if (isAlways && watched) {
    return passed(
      "node-restart-policy",
      "Automatic restart",
      `Container ${name} uses restart policy always`,
      "Alloco restarts automatically after a crash or a reboot.",
    );
  }
  return {
    id: "node-restart-policy",
    status: "degraded",
    title: "Alloco may not restart by itself",
    found: isAlways
      ? `containerd does not watch container ${name}`
      : `Container ${name} uses restart policy ${restartPolicy}`,
    effect: "After a crash or a reboot, Alloco stays down until someone starts it.",
    fix: [
      { text: "Run this on the host:" },
      { command: `${alloco} node start ${InstallSettings.shellQuote(name)}` },
    ],
  };
};

export const unreadableRestart = (why: string): Check => ({
  id: "node-restart-policy",
  status: "report",
  title: "Automatic restart could not be checked",
  found: `Alloco could not read its own container: ${why}`,
  effect: "Alloco cannot tell whether it restarts after a crash or a reboot.",
  fix: say("Check again once containerd answers."),
});

const LISTED = 10;
const andMore = (count: number) => (count > LISTED ? ` and ${count - LISTED} more` : "");

const isStopped = (state: string | null) => state === "created" || state === "exited";

/** Alloco reports them and leaves them alone: a restored database may only have forgotten them. */
export const orphanedObjects = (orphans: OwnedObjects.Found["orphans"]): Check => {
  const id = "orphaned-objects";
  const title = "Unknown containers and volumes";
  if (orphans.length === 0) {
    return passed(
      id,
      title,
      "Every Alloco container and volume belongs to something in the database",
      "Nothing Alloco made runs or takes disk space without the panel showing it.",
    );
  }
  const shown = Arr.take(orphans, LISTED);
  const names = Arr.map(shown, ({ name, type }) => `${type} ${name}`);
  const containers = Arr.filter(shown, ({ type }) => type === "container");
  return {
    id,
    status: "report",
    title,
    found: `The database does not know ${Arr.join(names, ", ")}${andMore(orphans.length)}.`,
    effect: "They keep their disk, memory and ports. Alloco does not touch them.",
    fix: [
      {
        text: "They are usually left over from a restored backup or a rolled back update. Look at each one on the host, and remove those that nobody needs.",
      },
      // One that runs may be a server made after the backup, with people on it.
      ...Arr.flatMap(containers, ({ id: container, name, state }) =>
        isStopped(state)
          ? [
              { text: `To remove container ${name}:` },
              { command: ByHand.removalOfStopped(container) },
            ]
          : [{ text: `Container ${name} (${container}) is ${state}. Someone may use it.` }],
      ),
    ],
  };
};

export const strayServers = (strays: OwnedObjects.Found["strays"]): Check => {
  const id = "stray-servers";
  if (strays.length === 0) {
    return passed(
      id,
      "Copies of servers",
      "Every server container is the one Alloco runs for its server",
      "No copy of a server writes to its volumes beside it.",
    );
  }
  const shown = Arr.map(Arr.take(strays, LISTED), ({ copy, server }) => ({
    ...copy,
    server,
    unit: copy.labels[Label.unitName] ?? copy.labels[Label.unit] ?? "a server",
  }));
  const names = Arr.map(shown, ({ name, state, unit }) => `${name}, a copy of ${unit} (${state})`);
  const isLive = Arr.some(strays, ({ copy }) => !isStopped(copy.state));
  const isKnown = Arr.every(strays, ({ server }) => server !== undefined);
  return {
    id,
    status: isLive ? "degraded" : "report",
    title: !isKnown
      ? "Alloco cannot tell which container is a server's"
      : isLive
        ? "A second container of a server runs"
        : "Servers have containers left over",
    found: isKnown
      ? `Alloco does not use ${Arr.join(names, "; ")}${andMore(strays.length)}.`
      : `These containers may be a server's own, or copies: ${Arr.join(names, "; ")}${andMore(strays.length)}.`,
    effect:
      "A second copy can damage the server's files. Backups, restores and file changes are refused on the volumes it uses.",
    fix: Arr.flatMap(
      shown,
      ({ id: container, name, server, state, unit }): Array<Catalog.HealthStep> => {
        if (server === undefined) {
          const text = `${name} (${container}) is ${state}. It may be the server ${unit}: find out which container has its latest files before you remove any.`;
          return [{ text }];
        }
        const keep = `Keep container ${server.id}, which is the server ${unit}.`;
        if (isStopped(state)) {
          return [
            { text: `${keep} Remove ${name}:` },
            { command: ByHand.removalOfStopped(container) },
          ];
        }
        // People may be on the copy while the server itself is down.
        return server.state === "running"
          ? [{ text: `${keep} Remove ${name}:` }, { command: ByHand.removal([container]) }]
          : [
              {
                text: `${keep} It is ${server.state}, and ${name} (${container}) is ${state}. Start the server, then check again.`,
              },
            ];
      },
    ),
  };
};

export const unlistedObjects = (why: string): Check => ({
  id: "orphaned-objects",
  status: "report",
  title: "Containers and volumes could not be listed",
  found: `The engine did not list Alloco's containers and volumes: ${why}`,
  effect: "Copies of servers, and containers and volumes the database does not know, stay unseen.",
  fix: say("Check again once the engine answers."),
});

const CROWDSEC_SETTINGS = "Node → System → CrowdSec";

export const crowdsec = (crowdsec: CrowdSecState): Check => {
  const failing = { id: "crowdsec", status: "degraded" } as const;
  switch (crowdsec.state) {
    case "off":
      return passed(
        "crowdsec",
        "CrowdSec",
        "Off",
        `The gateway lets everyone in. Turn it on under ${CROWDSEC_SETTINGS}.`,
      );
    case "working":
      return passed(
        "crowdsec",
        "CrowdSec",
        `${Arr.join(crowdsec.appsecUrl === null ? [crowdsec.url] : [crowdsec.url, crowdsec.appsecUrl], " and ")} accept${crowdsec.appsecUrl === null ? "s" : ""} the key`,
        `The gateway refuses the visitors it bans on every domain${crowdsec.guardPanel ? "" : " but the panel's"}${crowdsec.appsecUrl === null ? "" : ", and AppSec inspects requests to every domain but the panel's"}.`,
      );
    case "appsec_failing":
      return {
        ...failing,
        title: "CrowdSec AppSec does not work",
        found: `Alloco could not use ${crowdsec.url}: ${crowdsec.reason}.`,
        effect: "Bans still apply, but requests get in without being inspected.",
        fix: say(
          `Check that CrowdSec has an appsec source that listens on the address under ${CROWDSEC_SETTINGS}, then restart CrowdSec.`,
        ),
      };
    case "unreachable":
      return {
        ...failing,
        title: "CrowdSec does not answer",
        found: `Alloco could not use ${crowdsec.url}: ${crowdsec.reason}.`,
        effect: "Domains stay up, but the gateway does not hear of new bans.",
        fix: [
          {
            text: `Check that CrowdSec runs and that its address under ${CROWDSEC_SETTINGS} is right. On its host:`,
          },
          { command: "cscli lapi status" },
        ],
      };
    case "key_refused":
      return {
        ...failing,
        title: "CrowdSec refuses the key",
        found: `${crowdsec.url} does not accept the bouncer key.`,
        effect: "Domains stay up, but the gateway does not hear of new bans.",
        fix: [
          {
            text: `Make a new key where CrowdSec runs, then save it under ${CROWDSEC_SETTINGS}. If the name is taken, choose another:`,
          },
          { command: "cscli bouncers add alloco" },
        ],
      };
    case "key_unreadable":
      return {
        ...failing,
        title: "CrowdSec's key cannot be read",
        found: "Alloco could not decrypt the stored bouncer key.",
        effect: "Domains stay up, but banned visitors get in.",
        fix: say(`Enter the key again under ${CROWDSEC_SETTINGS}.`),
      };
    case "networks_unknown":
      return {
        ...failing,
        title: "CrowdSec waits for Cloudflare's networks",
        found: "Alloco has never been able to fetch the list of Cloudflare's networks.",
        effect:
          "Banned visitors get in. Without the list, a ban could refuse everybody behind Cloudflare.",
        fix: say(
          "Check that this node can open https://www.cloudflare.com/ips-v4. Alloco tries again every 10 minutes.",
        ),
      };
    case "waiting":
      return {
        id: "crowdsec",
        status: "report",
        title: "CrowdSec is not in use yet",
        found: crowdsec.reason,
        effect: "Domains stay up, but banned visitors get in until then.",
        fix: say("Wait up to 2 minutes. If this stays, check that the gateway runs."),
      };
    case "gateway_refused":
      return {
        ...failing,
        title: "The gateway cannot use CrowdSec",
        effect: "Domains stay up, but banned visitors get in.",
        ...(lacksModule(crowdsec.reason)
          ? {
              found: "The gateway's image does not have the CrowdSec module.",
              fix: say(
                "Use Alloco's own gateway image, or add the http and appsec modules of github.com/hslatman/caddy-crowdsec-bouncer to yours. Alloco tries again every 10 minutes.",
              ),
            }
          : {
              found: `Caddy refused CrowdSec's configuration: ${crowdsec.reason}`,
              fix: say(
                "Wait a minute: Alloco tries again every 30 seconds. If this stays, read the gateway's log on the host.",
              ),
            }),
      };
  }
};

export type StorageUses = Omit<
  Catalog.HealthStorage,
  "availableBytes" | "totalBytes" | "neededBytes" | "otherBytes"
>;

const HEADROOM_SHARE = 0.1;
const GiB = 1024 ** 3;

const otherBytes = (usedBytes: number, uses: StorageUses) => {
  const sizes = [uses.volumeBytes, uses.buildCacheBytes, uses.imageBytes, uses.backupBytes];
  const known = Arr.filter(sizes, Predicate.isNotNull);
  return known.length < sizes.length ? null : Math.max(0, usedBytes - Num.sumAll(known));
};

export const bytesToFree = ({ availableBytes, totalBytes }: HostProbe["storageHeadroom"]) => {
  const wanted = Math.max(reserveOf(totalBytes), Math.ceil(totalBytes * HEADROOM_SHARE));
  return Math.max(0, wanted - availableBytes);
};

const roundedUp = (bytes: number) => {
  const step = bytes >= GiB ? GiB / 10 : Bytes.MiB;
  return Bytes.format(Math.ceil(bytes / step) * step);
};

export const storageHeadroom = (
  { storageHeadroom: room }: Pick<HostProbe, "storageHeadroom">,
  uses?: StorageUses,
): Check => {
  const { availableBytes, totalBytes } = room;
  if (totalBytes === 0) {
    return {
      id: "storage-headroom",
      status: "degraded",
      title: "Disk space is unknown",
      found: "The filesystem of the volumes directory reports no size.",
      effect: "Alloco cannot tell when the disk is full.",
      fix: say("Check that the volumes directory exists and can be read."),
    };
  }
  const neededBytes = bytesToFree(room);
  if (neededBytes === 0) {
    return passed(
      "storage-headroom",
      "Disk space",
      `${Bytes.format(availableBytes)} free of ${Bytes.format(totalBytes)}`,
      "Images, builds, logs and temporary backup files have room beside the volumes.",
    );
  }
  const reserve = reserveOf(totalBytes);
  const isLow = belowReserve(room);
  const target =
    totalBytes * HEADROOM_SHARE > reserve ? `${HEADROOM_SHARE * 100}%` : Bytes.format(reserve);
  const check: Check = {
    id: "storage-headroom",
    status: isLow ? "degraded" : "report",
    title: isLow ? "Disk is almost full" : "Disk is getting full",
    found: `Free ${roundedUp(neededBytes)} to get back to ${target}`,
    effect: isLow
      ? `Less than ${Bytes.format(reserve)} is free, so Alloco refuses backups and uploads. Image downloads, builds, logs and certificates may fail.`
      : "Images, build cache, logs and temporary backup files need room too. Volume limits do not cover them.",
    fix: say("Delete what nobody needs from the largest volumes, or grow the disk."),
  };
  if (uses === undefined) return check;
  const other = otherBytes(totalBytes - availableBytes, uses);
  return {
    ...check,
    storage: { availableBytes, totalBytes, neededBytes, ...uses, otherBytes: other },
  };
};

export const engineRecovery = (reason: string): Check => ({
  id: "engine-recovery",
  title: "Servers wait for the container engine",
  status: "degraded",
  found: `Alloco could not record its volumes again after the engine came back: ${reason}`,
  effect: "Servers do not start, and changes that need the engine are refused, until it does.",
  fix: say(
    "Alloco tries again every few seconds. If this stays, check that containerd answers and that the volumes directory is readable.",
  ),
});

export const lastUpdate = (
  { kind, stage, to, next, updatedAt, failure }: UpdateRecord,
  alloco: string,
): Check => {
  const isRestart = kind === "restart";
  const at = iso(updatedAt);
  if (stage === "done" && next === "none") {
    return passed(
      "last-update",
      "Last update or restart",
      isRestart ? `Restarted at ${at}` : `Updated to ${to.version} at ${at}`,
      isRestart ? "Alloco runs with its saved settings." : "The update completed.",
    );
  }
  const subject = isRestart ? "The restart" : `The update to ${to.version}`;
  if (stage === "rolled_back") {
    return {
      id: "last-update",
      status: "report",
      title: `The last ${kind} was rolled back`,
      found: `${subject} rolled back at ${at}: ${failure ?? "no reason recorded"}`,
      effect: isRestart
        ? "Alloco runs as it did before the restart; saved settings still wait for one."
        : "The previous release is running.",
      fix: [
        { text: `Fix the reported problem, then ${isRestart ? "restart" : "update"} again.` },
        { text: "See the details on the host:" },
        { command: `${alloco} update status` },
      ],
    };
  }
  return {
    id: "last-update",
    status: "report",
    title: isRestart ? "A restart is not finished" : "An update is not finished",
    found: `${subject} did not end. Last change at ${at}.`,
    effect: `Alloco blocks changes and scheduled backups until the ${kind} finishes or rolls back.`,
    fix: [{ text: "See the next step on the host:" }, { command: `${alloco} update status` }],
  };
};

export const unreadableUpdate = (why: string, alloco: string): Check => ({
  id: "last-update",
  status: "report",
  title: "The update record cannot be read",
  found: why,
  effect: "Updates and recovery are blocked until the update record can be read.",
  fix: [{ text: "See how to recover it, on the host:" }, { command: `${alloco} update status` }],
});

const OFFSITE_STALE_AFTER = 2 * 24 * 60 * 60 * 1000;

export const offsiteBackup = (configured: boolean, state: State | null, now: number): Check => {
  if (!configured) {
    return {
      id: "offsite-database-backup",
      status: "report",
      title: "Database backups are only on this node",
      found: "Losing this node's disk loses the database and every backup of it.",
      effect: "Alloco copies each new database backup to the bucket.",
      fix: say("Add an S3 bucket."),
    };
  }
  if (state === null) {
    return {
      id: "offsite-database-backup",
      status: "report",
      title: "The first off-site copy is on its way",
      found: "The first off-site copy has not been uploaded yet.",
      effect: "Until then, database backups are only stored on this node.",
      fix: say("Wait a few minutes. The upload starts on its own."),
    };
  }
  const { copies, newest, problem } = state;
  const last =
    newest === null
      ? "The bucket has no copy yet."
      : `The newest copy is from ${iso(newest.createdAt)}.`;
  if (problem !== null) {
    return {
      id: "offsite-database-backup",
      status: "degraded",
      title: "Off-site database backups fail",
      found: `The last off-site upload failed: ${problem.detail}. ${last}`.replace("..", "."),
      effect: "Local database backups continue. Alloco retries the copy every hour.",
      fix: [
        {
          text: "Check the bucket's address, credentials and permissions. Then test it in the panel, or with:",
        },
        { command: "alloco system backups offsite test" },
      ],
    };
  }
  if (newest === null || now - newest.createdAt > OFFSITE_STALE_AFTER) {
    return {
      id: "offsite-database-backup",
      status: "degraded",
      title: "The off-site database backup is old",
      found: `No off-site copy is newer than 2 days. ${last}`,
      effect: "Restoring from the bucket would bring back an old database.",
      fix: say(
        "Check that local database backups still run under Node → System → Database backups.",
      ),
    };
  }
  return passed(
    "offsite-database-backup",
    "Off-site database backup",
    `${last} The bucket holds ${copies === 1 ? "1 copy" : `${copies} copies`}.`,
    "The database can be restored after losing this node's disk.",
  );
};

export const masterKeyBackup = (backedUpAt: number | null): Check =>
  backedUpAt === null
    ? {
        id: "master-key-backup",
        status: "report",
        title: "No saved copy of the master key was confirmed",
        found: "Without it, a restored database cannot decrypt its secrets.",
        effect: "Database backups never include the key.",
        fix: say(
          "Save the key in your password manager and confirm it. It never changes, so once is enough.",
        ),
      }
    : passed(
        "master-key-backup",
        "Master key backup",
        `A saved copy of master.key was confirmed on ${iso(backedUpAt)}.`,
        "A restored database can decrypt its secrets.",
      );
