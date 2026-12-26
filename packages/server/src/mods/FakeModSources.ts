/**
 * GitHub as the mod manager sees it, for tests and the fake node: the Mindustry mod list, topic
 * searches, releases and their assets. Every mod is made up. `FakeModSourcesControl` publishes new
 * releases and breaks downloads half-way.
 */
import * as NodeZlib from "node:zlib";

import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";

interface FakeMod {
  readonly repo: string;
  readonly name: string;
  readonly description: string;
  readonly stars: number;
  readonly topic: "mindustry-mod" | "mindustry-plugin";
  readonly icon?: boolean;
  readonly minGameVersion?: string;
  readonly java?: boolean;
  readonly hidden?: boolean;
  version: string;
  broken?: boolean;
  padding?: number;
}

const MODS: ReadonlyArray<FakeMod> = [
  {
    repo: "aurora-labs/frontier-turrets",
    icon: true,
    name: "Frontier Turrets",
    description: "Twelve long-range turrets with their own ammunition chains.",
    stars: 412,
    topic: "mindustry-mod",
    minGameVersion: "146",
    java: true,
    version: "3.2.0",
  },
  {
    repo: "ironleaf/conveyor-plus",
    icon: true,
    name: "Conveyor Plus",
    description: "Armoured, plastanium and phase conveyors that keep up with late-game factories.",
    stars: 268,
    topic: "mindustry-mod",
    minGameVersion: "146",
    java: false,
    version: "1.8.1",
  },
  {
    repo: "pixelforge/serpulo-expanded",
    name: "Serpulo Expanded",
    description: "Six new sectors between Frozen Forest and Craters, with their own bosses.",
    stars: 197,
    topic: "mindustry-mod",
    minGameVersion: "146",
    java: true,
    version: "0.9.4",
  },
  {
    repo: "tidewater/better-units",
    name: "Better Units",
    description: "Retuned naval units and two new support boats.",
    stars: 88,
    topic: "mindustry-mod",
    minGameVersion: "140",
    java: false,
    version: "2.0",
  },
  {
    repo: "nomad-dev/sector-tools",
    name: "Sector Tools",
    description: "Planning overlays for the next major release of Mindustry.",
    stars: 41,
    topic: "mindustry-mod",
    minGameVersion: "999",
    java: true,
    version: "0.1.0",
  },
  {
    repo: "quarry-ops/server-essentials",
    name: "server-essentials",
    description: "Votekick, rules per map, join messages and an admin log for public servers.",
    stars: 153,
    topic: "mindustry-plugin",
    java: true,
    version: "5.1.0",
  },
  {
    repo: "beacon-works/anti-grief",
    name: "anti-grief",
    description: "Tracks who placed and broke every block, and rolls griefers back.",
    stars: 77,
    topic: "mindustry-plugin",
    java: true,
    version: "2.3.1",
  },
  {
    repo: "lantern-dev/discord-bridge",
    name: "discord-bridge",
    description: "Relays chat between the server and a Discord channel.",
    stars: 34,
    topic: "mindustry-plugin",
    java: true,
    version: "1.0.2",
  },
  {
    repo: "flaky/broken-download",
    name: "broken-download",
    description: "Its download stops half-way.",
    stars: 0,
    topic: "mindustry-plugin",
    java: true,
    version: "1.0.0",
    broken: true,
  },
];

const encoder = new TextEncoder();

const crc = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return (bytes: Uint8Array) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = (table[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
})();

export const storedZip = (files: Readonly<Record<string, string>>) => {
  const locals: Array<Uint8Array> = [];
  const centrals: Array<Uint8Array> = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = encoder.encode(name);
    const data = encoder.encode(text);
    const sum = crc(data);
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const directorySize = centrals.reduce((total, each) => total + each.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, directorySize, true);
  ev.setUint32(16, offset, true);
  const parts = [...locals, ...centrals, end];
  const bytes = new Uint8Array(parts.reduce((total, each) => total + each.length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
};

const chunk = (type: string, data: Uint8Array) => {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(encoder.encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
  return out;
};

/** An 8x8 pixel-art PNG coloured after `seed`, as the mod list's icons often are. */
const pngOf = (seed: string) => {
  const hash = Crypto.sha256Bytes(seed);
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, 8);
  view.setUint32(4, 8);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = new Uint8Array(8 * 25);
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const lit = ((hash[y] ?? 0) >> (x < 4 ? x : 7 - x)) & 1;
      rows.set(
        lit === 1 ? [hash[8] ?? 0, hash[9] ?? 0, hash[10] ?? 0] : [24, 24, 32],
        y * 25 + 1 + x * 3,
      );
    }
  }
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", NodeZlib.deflateSync(rows)),
    chunk("IEND", new Uint8Array()),
  ];
  const bytes = new Uint8Array(parts.reduce((total, each) => total + each.length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
};

const slug = (mod: FakeMod) => mod.repo.slice(mod.repo.indexOf("/") + 1);

const metaOf = (mod: FakeMod): Readonly<Record<string, string>> => ({
  ...fieldsOf(mod),
  ...(mod.padding === undefined ? {} : { "padding.bin": "x".repeat(mod.padding) }),
});

const fieldsOf = (mod: FakeMod) =>
  mod.topic === "mindustry-plugin"
    ? {
        "plugin.json": `{"name":"${slug(mod)}","displayName":"${mod.name}","version":"${mod.version}","main":"fake.Main","minGameVersion":"146"}`,
      }
    : {
        "mod.hjson": [
          `name: ${slug(mod)}`,
          `displayName: "[#1ba8fa[]]${mod.name}[white[]] \uE80D"`,
          `description: "${mod.description}\\n\nFrom the fake mod list."`,
          `version: ${mod.version}`,
          `minGameVersion: ${mod.minGameVersion ?? "146"}`,
          ...(mod.hidden === true ? ["hidden: true"] : []),
        ].join("\n"),
      };

const assetOf = (mod: FakeMod) => ({ name: `${slug(mod)}.jar`, bytes: storedZip(metaOf(mod)) });

const zipballOf = (mod: FakeMod) =>
  storedZip(
    Object.fromEntries(
      Object.entries(metaOf(mod)).map(([file, text]) => [
        `${mod.repo.replace("/", "-")}-1a2b3c4/${file}`,
        text,
      ]),
    ),
  );

const tagOf = (mod: FakeMod) => `v${mod.version}`;

const releaseOf = (mod: FakeMod) => {
  const asset = assetOf(mod);
  return {
    tag_name: tagOf(mod),
    draft: false,
    prerelease: false,
    name: `${mod.name} ${mod.version}`,
    assets: [
      {
        name: asset.name,
        size: asset.bytes.length,
        browser_download_url: `https://github.com/${mod.repo}/releases/download/${tagOf(mod)}/${asset.name}`,
      },
    ],
  };
};

const listingOf = (mod: FakeMod) => ({
  repo: mod.repo,
  internalName: slug(mod),
  name: mod.name,
  author: mod.repo.slice(0, mod.repo.indexOf("/")),
  lastUpdated: "2026-12-20T10:00:00Z",
  stars: mod.stars,
  version: mod.version,
  minGameVersion: mod.minGameVersion ?? "146",
  hasJava: mod.java ?? true,
  hasScripts: mod.java === false,
  description: mod.description,
  hasIcon: mod.icon === true,
  ...(mod.icon === true ? { iconHash: Crypto.sha256Hex(mod.repo).toUpperCase() } : {}),
});

const searchItemOf = (mod: FakeMod) => ({
  full_name: mod.repo,
  name: slug(mod),
  owner: { login: mod.repo.slice(0, mod.repo.indexOf("/")) },
  description: mod.description,
  stargazers_count: mod.stars,
  pushed_at: "2026-12-18T09:00:00Z",
});

interface Shape {
  readonly answer: (url: URL) => Response;
  readonly publish: (repo: string, version: string, padding?: number) => Effect.Effect<void>;
  /** The bytes of the release asset `repo` offers now. */
  readonly asset: (repo: string) => Uint8Array;
  readonly breakDownloads: (repo: string, broken: boolean) => Effect.Effect<void>;
  /** Answers every request `when` matches with `reply`, before anything else. */
  readonly override: (when: (url: URL) => boolean, reply: () => Response) => Effect.Effect<void>;
}

export class FakeModSourcesControl extends Context.Service<FakeModSourcesControl, Shape>()(
  "alloco/mods/FakeModSourcesControl",
) {}

const json = (value: unknown) => Response.json(value);

const halfThenFail = (bytes: Uint8Array) =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, Math.floor(bytes.length / 2)));
        controller.error(new Error("connection reset"));
      },
    }),
  );

const make = Effect.sync(() => {
  const mods = MODS.map((mod) => ({ ...mod }));
  const find = (repo: string) => mods.find((mod) => mod.repo.toLowerCase() === repo.toLowerCase());

  const missing = () => new Response("Not Found", { status: 404 });

  const searched = (url: URL) => {
    const terms = (url.searchParams.get("q") ?? "").split(" ");
    const topic = terms.find((term) => term.startsWith("topic:"))?.slice(6);
    const words = terms.filter((term) => !term.includes(":") && term !== "");
    const items = mods.filter(
      (mod) =>
        mod.topic === topic &&
        words.every((word) => `${mod.repo} ${mod.description}`.toLowerCase().includes(word)),
    );
    return json({ total_count: items.length, items: items.map(searchItemOf) });
  };

  const fromRepo = (repo: string, rest: string) => {
    const mod = find(repo);
    if (mod === undefined) return missing();
    if (!rest.startsWith("zipball")) return json(releaseOf(mod));
    return new Response(null, {
      status: 302,
      headers: { location: `https://codeload.github.com/${mod.repo}/legacy.zip/refs/heads/main` },
    });
  };

  const api = (url: URL) => {
    if (url.pathname === "/search/repositories") return searched(url);
    const path = /^\/repos\/([^/]+\/[^/]+)\/(releases\/latest|zipball(?:\/.*)?)$/u.exec(
      url.pathname,
    );
    return path === null ? missing() : fromRepo(path[1] ?? "", path[2] ?? "");
  };

  const asset = (url: URL) => {
    const [, repo = "", tag = ""] =
      /^\/([^/]+\/[^/]+)\/releases\/download\/v([^/]+)\//u.exec(url.pathname) ?? [];
    const mod = find(repo);
    if (mod === undefined) return missing();
    const { bytes } = assetOf(tag === mod.version ? mod : { ...mod, version: tag, padding: 0 });
    return mod.broken === true ? halfThenFail(bytes) : new Response(bytes);
  };

  const zipball = (url: URL) => {
    const mod = find(url.pathname.split("/").slice(1, 3).join("/"));
    return mod === undefined ? missing() : new Response(zipballOf(mod));
  };

  const raw = (url: URL) => {
    const icon = /^\/Anuken\/MindustryMods\/master\/icons\/(.+)$/u.exec(url.pathname)?.[1];
    if (icon === undefined) {
      return json(mods.filter((mod) => mod.topic === "mindustry-mod").map(listingOf));
    }
    const mod = find(icon.replace("_", "/"));
    return mod?.icon === true ? new Response(pngOf(mod.repo)) : missing();
  };

  const HOSTS: Readonly<Record<string, (url: URL) => Response>> = {
    "raw.githubusercontent.com": raw,
    "api.github.com": api,
    "codeload.github.com": zipball,
    "github.com": asset,
  };

  const overrides: Array<{ readonly when: (url: URL) => boolean; readonly reply: () => Response }> =
    [];
  const answer = (url: URL): Response =>
    (
      overrides.find((each) => each.when(url))?.reply ??
      (() => (HOSTS[url.hostname] ?? missing)(url))
    )();

  const control: Shape = {
    answer,
    publish: (repo, version, padding) =>
      Effect.sync(() => {
        const mod = find(repo);
        if (mod === undefined) return;
        mod.version = version;
        if (padding !== undefined) mod.padding = padding;
      }),
    asset: (repo) => {
      const mod = find(repo);
      return mod === undefined ? new Uint8Array() : assetOf(mod).bytes;
    },
    override: (when, reply) => Effect.sync(() => void overrides.unshift({ when, reply })),
    breakDownloads: (repo, broken) =>
      Effect.sync(() => {
        const mod = find(repo);
        if (mod !== undefined) mod.broken = broken;
      }),
  };
  return control;
});

export const layer = Layer.effect(FakeModSourcesControl, make);

export const client = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(FakeModSourcesControl, (control) =>
    HttpClient.make((request) =>
      Effect.sync(() => HttpClientResponse.fromWeb(request, control.answer(new URL(request.url)))),
    ),
  ),
);
