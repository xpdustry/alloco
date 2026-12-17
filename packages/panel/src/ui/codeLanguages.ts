import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";

import { shellName } from "./shellScript.ts";

const PROPERTIES = "Properties files";

const BY_NAME: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:Docker|Container)file(?:\..+)?$/u, "Dockerfile"],
  [/\.(?:docker|container)file$/iu, "Dockerfile"],
  // Use nginx grammar for Caddyfiles; no dedicated Caddy grammar ships.
  [/^Caddyfile(?:\..+)?$/u, "Nginx"],
  [/nginx.*\.conf$/iu, "Nginx"],
  [/^\.env(?:\..+)?$/u, PROPERTIES],
  [/\.(?:cfg|conf|env|ini|properties)$/iu, PROPERTIES],
  [/\.(?:jsonc|json5|mcmeta)$/iu, "JSON"],
  [/\.ya?ml$/iu, "YAML"],
];

const named = (name: string) => languages.find((language) => language.name === name) ?? null;

export const languageOf = (filename: string | undefined): LanguageDescription | null => {
  if (filename === undefined) return null;
  const base = filename.slice(filename.lastIndexOf("/") + 1);
  const pattern = BY_NAME.find(([test]) => test.test(base));
  if (pattern !== undefined) return named(pattern[1]);
  if (shellName(base)) return named("Shell");
  return (
    LanguageDescription.matchFilename(languages, base) ??
    LanguageDescription.matchFilename(languages, base.toLowerCase())
  );
};
