import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";

import { assert, describe, it } from "@effect/vitest";

import * as InstallSettings from "./InstallSettings.ts";

const pasteCommand = (command: string) =>
  NodeChildProcess.spawnSync(
    "bash",
    ["-euo", "pipefail", "-c", `docker() { printf '%s\\n' "$@"; }\n${command}`],
    {
      encoding: "utf8",
      // oxlint-disable-next-line effecttsgo/process-env -- locate Bash without inheriting shell startup settings
      env: { PATH: NodeProcess.env["PATH"] },
    },
  );

const VALUES: InstallSettings.Values = {
  root: "/srv/alloco",
  name: "alloco",
  port: 4180,
  origins: "",
  s3LoopbackOrigins: "",
  nodeAddresses: "",
  addressPool: "",
  usernsOffset: undefined,
  logDir: undefined,
  gatewayCpuMillis: undefined,
  gatewayMemoryMib: undefined,
};

describe("install settings", () => {
  it("isolates managed files by install root and preserves custom mounts on update", () => {
    const { managedDir } = InstallSettings.layoutOf("/opt/one");
    assert.notStrictEqual(managedDir, InstallSettings.layoutOf("/opt/two").managedDir);
    const old = {
      name: "one",
      networkMode: "host",
      env: { ALLOCO_VOLUMES_DIR: "/opt/one/volumes", ALLOCO_MANAGED_DIR: "/opt/one/managed" },
      binds: ["/opt/one/managed:/opt/one/managed"],
    };
    const next = InstallSettings.migrateManagedBind(old);
    assert.deepStrictEqual(next.binds, [`${managedDir}:${managedDir}`]);
    assert.strictEqual(next.env["ALLOCO_MANAGED_DIR"], managedDir);
    assert.strictEqual(InstallSettings.migrateManagedBind(next), next);
    const custom = { ...old, binds: ["/custom:/opt/one/managed"] };
    assert.strictEqual(InstallSettings.migrateManagedBind(custom), custom);
  });

  it("takes the origins and addresses the node can use, and only those", () => {
    for (const origin of [
      "https://panel.example",
      "http://[::1]:8080/",
      "https://example.com:65535",
      "http://203.0.113.7:4180",
      "HTTPS://Panel.Example",
      "https://example.com:443",
      "https://panel.example.com",
      "https://panel.example.com:8443",
      "http://127.0.0.1:4180/",
    ]) {
      assert.isTrue(InstallSettings.isOrigin(origin), origin);
    }
    for (const origin of [
      "ftp://x",
      "https://",
      "https://a b",
      "",
      "https://example.com:65536",
      "https://example.com:0",
      "https://example.com:",
      "https://example.com:/",
      "https://example.com/path",
      "https://example.com?q=1",
      "https://example.com?",
      "https://example.com#",
      "https://user@example.com",
      "https://999.1.1.1",
      "http://[2001:::1]:8080",
      // What `URL` would mend into an origin, were it asked first.
      "http:example.com",
      "https:/example.com",
      "https://example.net/sub/..",
      "https://example.net/.",
      "https://example.net\\",
      "https://user:pw@example.com",
      // `URL` trims what surrounds it, and a port's trailing whitespace.
      "https://example.com: ",
      " https://example.com",
      "https://example.com ",
      "https://example.com\t",
      "https://example.com:443\n",
    ]) {
      assert.isFalse(InstallSettings.isOrigin(origin), origin);
    }
    for (const address of [
      "203.0.113.7",
      "2001:db8::1",
      "::1",
      "2001:0db8:0000:0000:0000:0000:0000:0001",
      "::ffff:192.0.2.1",
    ]) {
      assert.isTrue(InstallSettings.isNodeAddress(address), address);
    }
    for (const address of [
      "example.com",
      "256.0.0.1",
      "01.2.3.4",
      "2001:::1",
      "1:2:3:4:5:6:7:8:9",
      "1::2:3:4:5:6:7:8",
      "fe80::1%eth0",
      "",
    ]) {
      assert.isFalse(InstallSettings.isNodeAddress(address), address);
    }
  });

  it("says every problem at once, each with its flag", () => {
    assert.deepStrictEqual(InstallSettings.problemsOf(VALUES), []);
    assert.deepStrictEqual(
      InstallSettings.problemsOf({
        root: "/srv/../etc",
        name: "a b",
        port: 4180.5,
        origins: "https://ok.example,ftp://x",
        s3LoopbackOrigins: "",
        nodeAddresses: "203.0.113.7,,example.com",
        addressPool: "10.42.0.0/24",
        usernsOffset: "1e5",
        logDir: "/srv/../etc",
        gatewayCpuMillis: "1.5",
        gatewayMemoryMib: "65537",
      }),
      [
        "--root must not hold ., .. or empty segments: /srv/../etc",
        "--log-dir must not hold ., .. or empty segments: /srv/../etc",
        "--name is not a container name: a b",
        "--port is not a port: 4180.5",
        "--origins: 'ftp://x' is not an http:// or https:// origin",
        "--node-addresses: '' is not an IPv4 or IPv6 address",
        "--node-addresses: 'example.com' is not an IPv4 or IPv6 address",
        "--address-pool: '10.42.0.0/24' is not an IPv4 /16 such as 10.42.0.0/16",
        "--userns-offset is not a subordinate id whose range fits 32 bits: 1e5",
        "--gateway-cpu-millis is not a whole number from 100 to 64000: 1.5",
        "--gateway-memory-mib is not a whole number from 128 to 65536: 65537",
      ],
    );
  });

  it("takes a log directory only outside the root", () => {
    const problems = (logDir: string) =>
      InstallSettings.problemsOf({ ...VALUES, logDir }).join("\n");
    for (const fine of ["/var/log/alloco", "/srv/alloco-logs", "/srv/logs/alloco"]) {
      assert.strictEqual(problems(fine), "", fine);
    }
    for (const refused of ["/srv/alloco", "/srv", "/", "/srv/alloco/logs", "/srv/alloco/data/x"]) {
      assert.include(problems(refused), "--log-dir must", refused);
    }
  });

  it("takes a userns offset only when its whole remap range fits 32-bit ids", () => {
    for (const offset of ["0", "231072", "4294901759"]) {
      assert.isTrue(InstallSettings.isUsernsOffset(offset), offset);
    }
    for (const offset of ["-1", "4294967296", "4294901760", "4294967294", "", " 1", "0x10"]) {
      assert.isFalse(InstallSettings.isUsernsOffset(offset), offset);
    }
  });

  it("keeps durable paths under the install root and omits empty settings", () => {
    const launch = InstallSettings.launchSettingsOf({
      layout: InstallSettings.layoutOf("/opt/alloco node"),
      name: "edge",
      port: 4181,
      dockerSocket: "/var/run/docker.sock",
      builderImage: undefined,
      gatewayImage: undefined,
      nodeAddresses: "",
      origins: "",
      s3LoopbackOrigins: "",
      addressPool: "",
      usernsOffset: undefined,
      gatewayCpuMillis: undefined,
      gatewayMemoryMib: undefined,
      subordinateIds: { uid: true, gid: false },
    });
    assert.deepStrictEqual(Object.keys(launch.env).toSorted(), [
      "ALLOCO_BACKUPS_DIR",
      "ALLOCO_CGROUP_ROOT",
      "ALLOCO_DATA_DIR",
      "ALLOCO_DOCKER_SOCKET",
      "ALLOCO_GATEWAY_LOG_DIR",
      "ALLOCO_GATEWAY_SOCKET_DIR",
      "ALLOCO_MANAGED_DIR",
      "ALLOCO_PORT",
      "ALLOCO_VOLUMES_DIR",
    ]);
    assert.strictEqual(launch.env["ALLOCO_VOLUMES_DIR"], "/opt/alloco node/volumes");
    assert.include(launch.binds, "/opt/alloco node/data:/data");
    assert.include(launch.binds, "/var/run:/host/docker-sock:ro");
    // The node sees the gateway's directories at fixed paths, and tells the engine where they are.
    assert.include(launch.binds, "/opt/alloco node/run:/run/alloco");
    assert.include(launch.binds, "/opt/alloco node/logs:/var/log/alloco");
    assert.strictEqual(launch.env["ALLOCO_GATEWAY_SOCKET_DIR"], "/opt/alloco node/run/gateway");
    assert.strictEqual(launch.env["ALLOCO_GATEWAY_LOG_DIR"], "/opt/alloco node/logs/gateway");
    // The host's remap ranges, for Node › Health: only the files the host has.
    assert.include(launch.binds, "/etc/subuid:/host/etc/subuid:ro");
    assert.notInclude(launch.binds.join(" "), "/etc/subgid");
    assert.isFalse(InstallSettings.holdsControl(launch));
    assert.isTrue(
      InstallSettings.holdsControl({ ...launch, env: { ALLOCO_ORIGINS: "https://a\nb" } }),
    );
  });

  it("keeps the operator's env, but every name the installer sets is the installer's", () => {
    const node = {
      layout: InstallSettings.layoutOf("/srv/alloco"),
      name: "alloco",
      port: 4180,
      dockerSocket: "/var/run/docker.sock",
      builderImage: undefined,
      gatewayImage: "gateway@sha256:new",
      nodeAddresses: "",
      origins: "https://panel.example",
      s3LoopbackOrigins: "",
      addressPool: "",
      usernsOffset: undefined,
      gatewayCpuMillis: "4000",
      gatewayMemoryMib: undefined,
      subordinateIds: { uid: false, gid: false },
    };
    const launch = InstallSettings.launchSettingsOf(node, {
      ALLOCO_LOG_LEVEL: "debug",
      ALLOCO_NODE_NAME: "eu-1",
      // No flag names these two: they stay.
      ALLOCO_ADDRESS_POOL: "10.43.0.0/16",
      ALLOCO_GATEWAY_MEMORY_MIB: "2048",
      ALLOCO_GATEWAY_CPU_MILLIS: "1000",
      ALLOCO_ORIGINS: "https://edited.example",
      ALLOCO_GATEWAY_IMAGE: "gateway@sha256:old",
      // Unset by its flag now: the installer's to drop.
      ALLOCO_NODE_ADDRESSES: "203.0.113.7",
      ALLOCO_PORT: "9999",
    });
    const legacy = {
      ...launch,
      env: { ...launch.env, ALLOCO_MANAGED_DIR: "/srv/alloco/managed" },
      binds: [
        "/srv/alloco/data:/data",
        "/srv/alloco/volumes:/srv/alloco/volumes",
        "/srv/alloco/managed:/srv/alloco/managed",
        "/srv/alloco/backups:/srv/alloco/backups",
        ...launch.binds.slice(4),
      ],
    };
    assert.deepStrictEqual(InstallSettings.migrateManagedBind(legacy), launch);
    assert.deepInclude(launch.env, {
      ALLOCO_LOG_LEVEL: "debug",
      ALLOCO_NODE_NAME: "eu-1",
      ALLOCO_ADDRESS_POOL: "10.43.0.0/16",
      ALLOCO_GATEWAY_MEMORY_MIB: "2048",
      ALLOCO_GATEWAY_CPU_MILLIS: "4000",
      ALLOCO_ORIGINS: "https://panel.example",
      ALLOCO_GATEWAY_IMAGE: "gateway@sha256:new",
      ALLOCO_PORT: "4180",
    });
    assert.notProperty(launch.env, "ALLOCO_NODE_ADDRESSES");

    const released = InstallSettings.withReleaseImages(launch, {
      builderImage: "buildkit@sha256:2",
    });
    assert.deepInclude(released.env, {
      ALLOCO_GATEWAY_IMAGE: "gateway@sha256:new",
      ALLOCO_BUILDER_IMAGE: "buildkit@sha256:2",
      ALLOCO_LOG_LEVEL: "debug",
    });
  });

  it("prints a doctor that sees the data, the backups and, read-only, the volumes, at their host paths", () => {
    const words = InstallSettings.closingWords(
      { layout: InstallSettings.layoutOf("/srv/alloco"), name: "alloco", port: 4180 },
      "/run/docker.sock",
      "registry.example/alloco:1",
    );
    const recovery = words
      .slice(words.findIndex((line) => line.includes("Recovery:")))
      .join("\n")
      .replace(/^\s*Recovery:/u, "");
    const pasted = pasteCommand(recovery);
    assert.strictEqual(pasted.status, 0, pasted.stderr);
    const args = pasted.stdout.trimEnd().split("\n");
    // Interactive, so `recover reset-password` reads a password piped into it.
    assert.deepStrictEqual(args.slice(0, 3), ["run", "--rm", "-i"]);
    const binds = args.flatMap((arg, at) => (args[at - 1] === "-v" ? [arg] : []));
    assert.includeMembers(binds, [
      "/srv/alloco/data:/srv/alloco/data",
      "/srv/alloco/backups:/srv/alloco/backups",
      "/srv/alloco/volumes:/srv/alloco/volumes:ro",
    ]);
    assert.includeMembers(
      args.flatMap((arg, at) => (args[at - 1] === "-e" ? [arg] : [])),
      [
        "ALLOCO_DATA_DIR=/srv/alloco/data",
        "ALLOCO_BACKUPS_DIR=/srv/alloco/backups",
        "ALLOCO_VOLUMES_DIR=/srv/alloco/volumes",
      ],
    );
    assert.deepStrictEqual(args.slice(-4), [
      "registry.example/alloco:1",
      "alloco",
      "recover",
      "doctor",
    ]);
  });

  it("prints an update command that pastes whole and runs in a container of its own", () => {
    const words = InstallSettings.closingWords(
      { layout: InstallSettings.layoutOf("/srv/my alloco"), name: "edge", port: 4180 },
      "/run/docker.sock",
      "registry.example/alloco:1",
    );
    assert.notInclude(words.join("\n"), "docker exec");
    // The commands parse as printed, placeholder and all.
    const commands = words
      .slice(words.findIndex((line) => line.includes("Updates:")))
      .map((line) => line.replace(/^\s*(?:Updates|Recovery):/u, ""));
    const parsed = NodeChildProcess.spawnSync("bash", ["-n", "-c", commands.join("\n")], {
      encoding: "utf8",
    });
    assert.strictEqual(parsed.status, 0, parsed.stderr);
    const from = words.findIndex((line) => line.includes("manifest=/path/to/manifest.json"));
    const to = words.findIndex((line) => line.includes("--manifest /manifest.json"));
    assert.isTrue(from >= 0 && to > from, words.join("\n"));
    const image = `ghcr.io/example/alloco@sha256:${"c".repeat(64)}`;
    const update = words
      .slice(from, to + 1)
      .join("\n")
      .replace(/^\s*Updates:/u, "")
      .replace("/path/to/manifest.json", "'/tmp/my manifest.json'")
      .replace("REPLACE_WITH_ITS_IMAGES_ALLOCO", image);
    // Pasted into a shell, with `docker` saying what it was given, one argument a line.
    const pasted = pasteCommand(update);
    assert.strictEqual(pasted.status, 0, pasted.stderr);
    assert.deepStrictEqual(pasted.stdout.trimEnd().split("\n"), [
      "run",
      "--rm",
      "--network",
      "host",
      "--userns",
      "host",
      "-v",
      "/srv/my alloco/data:/data",
      "-v",
      "/run:/host/docker-sock:ro",
      "-e",
      "ALLOCO_DOCKER_SOCKET=/host/docker-sock/docker.sock",
      "-v",
      "/tmp/my manifest.json:/manifest.json:ro",
      image,
      "alloco",
      "update",
      "run",
      "--container",
      "edge",
      "--manifest",
      "/manifest.json",
    ]);
  });
});

describe("the install's closing words", () => {
  it("name a command that reads the node's own log from its data directory", () => {
    const layout = InstallSettings.layoutOf("/srv/my alloco");
    const words = InstallSettings.closingWords(
      { layout, name: "edge", port: 4180 },
      "/run/docker.sock",
      "registry.example/alloco:1",
    );
    const command = InstallSettings.logsCommand(layout, "registry.example/alloco:1");
    assert.include(words, `               ${command}`);
    const pasted = pasteCommand(command);
    assert.strictEqual(pasted.status, 0, pasted.stderr);
    assert.deepStrictEqual(pasted.stdout.trimEnd().split("\n"), [
      "run",
      "--rm",
      "-v",
      "/srv/my alloco/data:/data:ro",
      "registry.example/alloco:1",
      "alloco",
      "recover",
      "logs",
      "--data-dir",
      "/data",
      "--tail",
      "200",
    ]);
  });

  it("embeds the bootstrap code in the setup URL when present and falls back to the file path when absent", () => {
    const layout = InstallSettings.layoutOf("/srv/alloco");
    const withCode = InstallSettings.closingWords(
      { layout, name: "alloco", port: 4180 },
      "/run/docker.sock",
      "registry.example/alloco:1",
      "boot.abc_123-XYZ",
    ).join("\n");
    assert.include(withCode, "http://127.0.0.1:4180/bootstrap#code=boot.abc_123-XYZ");
    assert.include(withCode, "/srv/alloco/data/bootstrap.code");

    const withoutCode = InstallSettings.closingWords(
      { layout, name: "alloco", port: 4180 },
      "/run/docker.sock",
      "registry.example/alloco:1",
    ).join("\n");
    assert.include(
      withoutCode,
      "http://127.0.0.1:4180/bootstrap with the code in /srv/alloco/data/bootstrap.code",
    );
    assert.notInclude(withoutCode, "#code=");
  });
});
