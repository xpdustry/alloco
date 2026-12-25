import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";

import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import * as InstallSettings from "./InstallSettings.ts";

/** Runs `script` with a `ctr` that prints what it is asked to run, one argument a line. */
const ranBy = (script: string, args: ReadonlyArray<string>, self: string) => {
  const ran = NodeChildProcess.spawnSync(
    "bash",
    [
      "-c",
      `exec() { "$@"; }
ctr() {
  case "$1 $2" in
    "containers ls") case "$3" in *"==edge") ;; *) printf 'CONTAINER IMAGE RUNTIME\\nalloco-1 ${self} runc\\n' ;; esac ;;
    "images ls") echo "\${4#name==}" ;;
    *) printf '%s\\n' "$@" ;;
  esac
}
${script}`,
      "alloco-node",
      ...args,
    ],
    {
      encoding: "utf8",
      // oxlint-disable-next-line effecttsgo/process-env -- locate Bash without inheriting shell startup settings
      env: { PATH: NodeProcess.env["PATH"] },
    },
  );
  assert.strictEqual(ran.status, 0, ran.stderr);
  return ran.stdout.trimEnd().split("\n");
};

const closing = (code?: string) =>
  InstallSettings.closingWords(
    { layout: InstallSettings.layoutOf("/srv/alloco"), name: "edge", port: 4180 },
    code,
  );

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
  logDir: undefined,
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
        httpPort: 0,
        httpsPort: 65_536,
        logDir: "/srv/../etc",
      }),
      [
        "--root must not hold ., .. or empty segments: /srv/../etc",
        "--log-dir must not hold ., .. or empty segments: /srv/../etc",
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

  it("keeps durable paths under the install root and omits empty settings", () => {
    const launch = InstallSettings.launchSettingsOf(nodeAt("/opt/alloco"));
    assert.deepStrictEqual(Object.keys(launch.env).toSorted(), [
      "ALLOCO_BACKUPS_DIR",
      "ALLOCO_CONTAINERD_SOCKET",
      "ALLOCO_DATA_DIR",
      "ALLOCO_ENGINE_DIR",
      "ALLOCO_GATEWAY_LOG_DIR",
      "ALLOCO_PORT",
      "ALLOCO_STATE_DIR",
      "ALLOCO_VOLUMES_DIR",
    ]);
    assert.strictEqual(launch.env["ALLOCO_VOLUMES_DIR"], "/opt/alloco/volumes");
    assert.strictEqual(launch.env["ALLOCO_GATEWAY_LOG_DIR"], "/opt/alloco/logs/gateway");
    assert.strictEqual(launch.logDir, "/opt/alloco/logs/node");
    assert.isFalse(InstallSettings.holdsControl(launch));
    assert.isTrue(
      InstallSettings.holdsControl({ ...launch, env: { ALLOCO_ORIGINS: "https://a\nb" } }),
    );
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
    const launch = InstallSettings.launchSettingsOf(node, {
      ALLOCO_LOG_LEVEL: "debug",
      ALLOCO_NODE_NAME: "eu-1",
      // No flag names the pool: it stays.
      ALLOCO_ADDRESS_POOL: "10.43.0.0/16",
      // Moved into the node settings, so no longer the installer's: the operator's until removed.
      ALLOCO_GATEWAY_MEMORY_MIB: "2048",
      ALLOCO_GATEWAY_CPU_MILLIS: "1000",
      ALLOCO_ORIGINS: "https://edited.example",
      ALLOCO_GATEWAY_IMAGE: "gateway@sha256:old",
      // Unset by its flag now: the installer's to drop.
      ALLOCO_NODE_ADDRESSES: "203.0.113.7",
      ALLOCO_PORT: "9999",
    });
    assert.deepInclude(launch.env, {
      ALLOCO_LOG_LEVEL: "debug",
      ALLOCO_NODE_NAME: "eu-1",
      ALLOCO_ADDRESS_POOL: "10.43.0.0/16",
      ALLOCO_GATEWAY_MEMORY_MIB: "2048",
      ALLOCO_GATEWAY_CPU_MILLIS: "1000",
      ALLOCO_ORIGINS: "https://panel.example",
      ALLOCO_GATEWAY_IMAGE: "gateway@sha256:new",
      ALLOCO_PORT: "4180",
    });
    assert.notProperty(launch.env, "ALLOCO_NODE_ADDRESSES");
    assert.notProperty(launch.env, "ALLOCO_HTTP_PORT");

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

  it("runs an alloco command in a container of its own, on the image the node uses", () => {
    const launch = {
      ...InstallSettings.launchSettingsOf(nodeAt("/opt/alloco")),
      name: "blue",
    };
    const script = InstallSettings.helperScript(launch);
    const image = "registry.example/alloco:1";
    const args = ranBy(script, ["recover", "doctor"], image);
    assert.deepStrictEqual(args.slice(0, 2), ["run", "--rm"]);
    const after = (flag: string) => args.filter((_, at) => args[at - 1] === flag);
    assert.includeMembers(after("--mount"), [
      "type=bind,src=/opt/alloco/data,dst=/opt/alloco/data,options=rbind:rslave:rw",
      "type=bind,src=/run,dst=/run,options=rbind:rslave:rw",
    ]);
    assert.includeMembers(after("--env"), [
      "ALLOCO_CONTAINER=blue",
      "ALLOCO_DATA_DIR=/opt/alloco/data",
      "ALLOCO_CONTAINERD_SOCKET=/run/containerd/containerd.sock",
    ]);
    assert.notInclude(args.join(" "), "ALLOCO_PORT");
    const command = args.slice(args.indexOf(image));
    assert.match(command[1] ?? "", /^alloco-tool-\d+-\d+$/u);
    assert.deepStrictEqual(command.slice(2), ["alloco", "recover", "doctor"]);
    assert.deepStrictEqual(ranBy(script, ["logs", "--tail", "5"], image).slice(-5), [
      "alloco",
      "node",
      "logs",
      "--tail",
      "5",
    ]);
  });
});

describe("the install's closing words", () => {
  it("embeds the bootstrap code in the setup URL when present and falls back to the file path when absent", () => {
    const withCode = closing("boot.abc_123-XYZ").join("\n");
    assert.include(withCode, "http://127.0.0.1:4180/bootstrap#code=boot.abc_123-XYZ");
    assert.include(withCode, "/srv/alloco/data/bootstrap.code");
    const withoutCode = closing().join("\n");
    assert.include(withoutCode, "http://127.0.0.1:4180/bootstrap");
    assert.include(withoutCode, " /srv/alloco/data/bootstrap.code");
    assert.notInclude(withoutCode, "#code=");
  });
});
