import { languageOf } from "./codeMirrorLanguages.ts";

const COMMON = ["{", "}", "[", "]", "=", ":", '"', "/", "-", "_"];

const FIRST: Readonly<Record<string, ReadonlyArray<string>>> = {
  YAML: [":", "-", "#", '"'],
  Properties: ["=", "#", ":", "-", "_"],
  TOML: ["=", '"', "[", "]", "#"],
  JSON: ["{", "}", "[", "]", '"', ":", ","],
  Shell: ["$", "/", "|", '"', "-", "=", "&"],
  Dockerfile: ["$", "/", '"', "-", "=", "\\", "&"],
  Caddyfile: ["{", "}", "@", "/", "*", ":", "#"],
  Nginx: ["{", "}", ";", "/", "$"],
  XML: ["<", ">", "/", "=", '"'],
  HTML: ["<", ">", "/", "=", '"'],
  Markdown: ["#", "-", "*", "`", "[", "]"],
};

const CODE = ["{", "}", "(", ")", "=", '"', ";", "/"];
const TEXT = [":", "-", "#", '"', "=", "/"];

export const mobileTypingKeysFor = (path: string): ReadonlyArray<string> => {
  const language = languageOf(path)?.name;
  const first = language === undefined ? TEXT : (FIRST[language] ?? CODE);
  return [...first, ...COMMON.filter((key) => !first.includes(key))];
};
