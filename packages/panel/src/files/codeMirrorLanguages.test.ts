import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { languageOf } from "./codeMirrorLanguages.ts";

const NAMES = [
  ["ops.json", "JSON"],
  ["pack.mcmeta", "JSON"],
  ["config.yml", "YAML"],
  ["CONFIG.YAML", "YAML"],
  ["paper.toml", "TOML"],
  ["pom.xml", "XML"],
  ["index.html", "HTML"],
  ["site.css", "CSS"],
  ["plugin.mjs", "JavaScript"],
  ["plugin.ts", "TypeScript"],
  ["App.tsx", "TSX"],
  ["README.md", "Markdown"],
  ["schema.sql", "SQL"],
  ["start.sh", "Shell"],
  [".bashrc", "Shell"],
  ["Dockerfile", "Dockerfile"],
  ["Containerfile.dev", "Dockerfile"],
  ["server.properties", "Properties"],
  [".env.production", "Properties"],
  ["my.cnf.conf", "Properties"],
  ["nginx.site.conf", "Nginx"],
  ["Caddyfile", "Caddyfile"],
  ["blog.caddyfile", "Caddyfile"],
  ["config.alloy", "Alloy"],
  ["bot.py", "Python"],
  ["Main.java", "Java"],
  ["main.rs", "Rust"],
  ["main.go", "Go"],
  ["init.lua", "Lua"],
  ["world.hpp", "C++"],
] as const;

describe("codeMirrorLanguages", () => {
  it.effect.each(NAMES)("loads a grammar for %s", ([file, name]) =>
    Effect.gen(function* () {
      const language = languageOf(`/data/conf.d/${file}`);
      if (language === null) return assert.fail(`${file} has no language`);
      assert.strictEqual(language.name, name);
      const support = yield* Effect.promise(() => language.load());
      assert.isAbove(support.language.parser.parse("a = 1\n").length, 0);
    }),
  );

  it.each(["latest.log", "world.dat", "json", "LICENSE"])("leaves %s as plain text", (file) => {
    assert.isNull(languageOf(`/data/${file}`));
  });
});
