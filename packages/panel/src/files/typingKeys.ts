import { languageOf } from "../ui/codeLanguages.ts";

const CODE = ["{", "}", "(", ")", "=", '"', ";", "/"];
const TEXT = [":", "-", "#", '"', "=", "/"];

/** What each kind of file needs most of what a phone's keyboard hides behind its number keys. */
const KEYS: Readonly<Record<string, ReadonlyArray<string>>> = {
  YAML: [":", "-", "#", '"', "=", "[", "]"],
  "Properties files": ["=", "#", ":", '"', "-", "_"],
  TOML: ["=", '"', "[", "]", "#", "-"],
  JSON: ["{", "}", "[", "]", '"', ":", ","],
  Shell: ["$", "/", "|", '"', "-", "=", "&"],
  Dockerfile: ["$", "/", '"', "-", "=", "\\", "&"],
  XML: ["<", ">", "/", "=", '"'],
  HTML: ["<", ">", "/", "=", '"'],
  Markdown: ["#", "-", "*", "`", "[", "]"],
};

/** The characters offered above a phone's keyboard while `path` is typed in. */
export const typingKeysOf = (path: string): ReadonlyArray<string> => {
  const language = languageOf(path)?.name;
  return language === undefined ? TEXT : (KEYS[language] ?? CODE);
};
