import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import * as InstallSettings from "./InstallSettings.ts";

const nodeAt = (root: string): InstallSettings.Node => ({
  layout: InstallSettings.layoutOf(root),
  name: "edge",
  port: 4181,
  containerdSocket: "/run/containerd/containerd.sock",
  storageDir: "/var/lib/containerd",
  builderImage: undefined,
  gatewayImage: undefined,
  nodeAddresses: "",
  origins: "",
  s3LoopbackOrigins: "",
  addressPool: "",
});

const VALUES: InstallSettings.Values = {
  root: "/srv/alloco",
  name: "alloco",
  port: 4180,
  origins: "",
  s3LoopbackOrigins: "",
  nodeAddresses: "",
  addressPool: "",
  httpPort: undefined,
  httpsPort: undefined,
};

describe("install settings", () => {
  it("gives each install root its own state directory", () => {
    const { stateDir } = InstallSettings.layoutOf("/opt/one");
    assert.match(stateDir, /^\/run\/alloco-[0-9a-f]{20}$/u);
    assert.notStrictEqual(stateDir, InstallSettings.layoutOf("/opt/two").stateDir);
    assert.strictEqual(InstallSettings.layoutOf("/srv/alloco").stateDir, "/run/alloco");
  });

  it("takes the origins and addresses the node can use, and only those", () => {
    for (const origin of [
      "https://panel.example",
      "http://[::1]:8080/",
      "http://203.0.113.7:4180",
    ]) {
      assert.isTrue(InstallSettings.isOrigin(origin), origin);
    }
    for (const origin of [
      "ftp://x",
      "https://",
      "",
      "https://example.com:65536",
      "https://example.com:/",
      "https://example.com/path",
      "https://example.com?q=1",
      "https://999.1.1.1",
      // What `URL` would mend into an origin, were it asked first.
      "http:example.com",
      "https://example.net/sub/..",
      "https://example.net\\",
      "https://user:pw@example.com",
      // `URL` trims what surrounds it, and a port's trailing whitespace.
      " https://example.com",
      "https://example.com:443\n",
    ]) {
      assert.isFalse(InstallSettings.isOrigin(origin), origin);
    }
    for (const address of ["203.0.113.7", "2001:db8::1"]) {
      assert.isTrue(InstallSettings.isNodeAddress(address), address);
    }
    for (const address of ["example.com", "256.0.0.1", "2001:::1", "fe80::1%eth0", ""]) {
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
        httpPort: 0,
        httpsPort: 65_536,
      }),
      [
        "--root must not hold ., .. or empty segments: /srv/../etc",
        "--name is not a container name: a b",
        "--port is not a port: 4180.5",
        "--http-port is not a port: 0",
        "--https-port is not a port: 65536",
        "--origins: 'ftp://x' is not an http:// or https:// origin",
        "--node-addresses: '' is not an IPv4 or IPv6 address",
        "--node-addresses: 'example.com' is not an IPv4 or IPv6 address",
        "--address-pool: '10.42.0.0/24' is not an IPv4 /16 such as 10.42.0.0/16",
      ],
    );
  });

  it("refuses given ports that clash, and leaves the ones not given to the saved settings", () => {
    const clash = (ports: Partial<InstallSettings.Values>) =>
      InstallSettings.problemsOf({ ...VALUES, port: 4180, ...ports });
    assert.deepStrictEqual(clash({ httpsPort: 4180 }), [
      "--port, --http-port and --https-port: Port 4180 cannot serve both the panel and the gateway.",
    ]);
    assert.deepStrictEqual(clash({ httpPort: 8080, httpsPort: 8080 }), [
      "--port, --http-port and --https-port: Port 8080 cannot serve both HTTP and HTTPS.",
    ]);
    assert.deepStrictEqual(clash({ httpPort: 443 }), []);
  });

  it("refuses a path that ctr or containerd would read as something else", () => {
    for (const root of ["/srv/Pat's alloco", "/srv/a,b", "/srv/a b", "/srv/a?b", "/srv/a%20b"]) {
      assert.deepStrictEqual(
        InstallSettings.problemsOf({ ...VALUES, root }),
        [`--root may only use letters, digits and _ @ + . / -: ${root}`],
        root,
      );
    }
  });

  it("mounts every directory at its host path, so runc finds what the node names", () => {
    const { mounts } = InstallSettings.launchSettingsOf(nodeAt("/opt/alloco"));
    assert.isTrue(mounts.every(({ source, target }) => source === target));
    const at = (path: string) => mounts.find(({ target }) => target === path);
    for (const path of [
      "/opt/alloco/data",
      "/opt/alloco/volumes",
      "/opt/alloco/backups",
      "/opt/alloco/engine",
      "/opt/alloco/logs",
      "/var/lib/containerd",
      "/run",
      "/sys",
    ]) {
      assert.deepInclude(at(path), { readOnly: false }, path);
    }
    assert.deepInclude(at("/etc/hosts"), { readOnly: true });
    assert.isUndefined(at("/opt/alloco"), "a missing data disk stops the node");
    assert.isUndefined(at("/run/containerd"), "/run already has it");
    const custom = InstallSettings.launchSettingsOf({
      ...nodeAt("/opt/alloco"),
      containerdSocket: "/opt/containerd/containerd.sock",
    });
    assert.isTrue(custom.mounts.some(({ target }) => target === "/opt/containerd"));
  });

  it("keeps the operator's env, but every name the installer sets is the installer's", () => {
    const node = {
      ...nodeAt("/srv/alloco"),
      port: 4180,
      gatewayImage: "gateway@sha256:new",
      origins: "https://panel.example",
    };
    const layout = InstallSettings.keptLogs(node.layout, {
      ALLOCO_GATEWAY_LOG_DIR: "/var/log/alloco/gateway",
    });
    assert.strictEqual(
      InstallSettings.launchSettingsOf({ ...node, layout }).logDir,
      "/var/log/alloco/node",
      "an older installer let one choose where logs go",
    );
    const launch = InstallSettings.launchSettingsOf(node, {
      ALLOCO_LOG_LEVEL: "debug",
      ALLOCO_NODE_NAME: "eu-1",
      // No flag names the pool: it stays.
      ALLOCO_ADDRESS_POOL: "10.43.0.0/16",
      ALLOCO_ORIGINS: "https://edited.example",
      ALLOCO_GATEWAY_IMAGE: "gateway@sha256:old",
      ALLOCO_NODE_ADDRESSES: "203.0.113.7",
      ALLOCO_PORT: "9999",
    });
    assert.deepInclude(launch.env, {
      ALLOCO_LOG_LEVEL: "debug",
      ALLOCO_NODE_NAME: "eu-1",
      ALLOCO_ADDRESS_POOL: "10.43.0.0/16",
      ALLOCO_ORIGINS: "https://panel.example",
      ALLOCO_GATEWAY_IMAGE: "gateway@sha256:new",
      ALLOCO_PORT: "4180",
    });
    assert.strictEqual(launch.env["ALLOCO_NODE_ADDRESSES"], "203.0.113.7", "no flag named it");
    const emptied = InstallSettings.launchSettingsOf({ ...node, origins: "none" }, launch.env);
    assert.notProperty(emptied.env, "ALLOCO_ORIGINS");
    assert.notProperty(launch.env, "ALLOCO_HTTP_PORT");
    assert.isFalse(InstallSettings.holdsControl(launch));
    assert.isTrue(InstallSettings.holdsControl({ ...launch, env: { ALLOCO_ORIGINS: "a\nb" } }));

    const moved = InstallSettings.launchSettingsOf(
      { ...node, httpPort: 8443 },
      { ALLOCO_HTTP_PORT: "8080", ALLOCO_HTTPS_PORT: "8443" },
    );
    assert.deepInclude(moved.env, { ALLOCO_HTTP_PORT: "8443", ALLOCO_HTTPS_PORT: "8443" });
    assert.isTrue(
      Result.isFailure(InstallSettings.launchPorts(moved)),
      "a new port and a kept one clash",
    );
    assert.isTrue(Result.isSuccess(InstallSettings.launchPorts(launch)));
    const onSavedPort = InstallSettings.launchSettingsOf(
      { ...node, port: 8443 },
      { ALLOCO_HTTPS_PORT: "8443" },
    );
    assert.isTrue(Result.isFailure(InstallSettings.launchPorts(onSavedPort)));

    const released = InstallSettings.withReleaseImages(launch, {
      builderImage: "buildkit@sha256:2",
    });
    assert.deepInclude(released.env, {
      ALLOCO_GATEWAY_IMAGE: "gateway@sha256:new",
      ALLOCO_BUILDER_IMAGE: "buildkit@sha256:2",
      ALLOCO_LOG_LEVEL: "debug",
    });
  });
});

it("names the alloco beside the data directory, as a shell takes it", () => {
  const commands = ["/srv/alloco/data", "/opt/my edge/data/", "/data", ".alloco-data"].map(
    InstallSettings.hostCommandOf,
  );
  assert.deepStrictEqual(commands, [
    "/srv/alloco/bin/alloco",
    "'/opt/my edge/bin/alloco'",
    "alloco",
    "alloco",
  ]);
});
