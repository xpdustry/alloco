import type { Runtime } from "@alloco/contract";

const EXTENSIONS: Readonly<Record<string, Runtime.PatchFormat>> = {
  properties: "properties",
  ini: "ini",
  cfg: "ini",
  yml: "yaml",
  yaml: "yaml",
  json: "json",
};

export const patchFormatOf = (path: string): Runtime.PatchFormat =>
  EXTENSIONS[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? "properties";

const scalarOf = (raw: string): Runtime.PatchScalar => {
  if (raw === "true") return true;
  if (raw === "false") return false;
  const number = Number(raw);
  return raw !== "" && Number.isFinite(number) ? number : raw;
};

export const parsePatchEntries = (text: string): ReadonlyArray<Runtime.KeyPatchEntry> =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes("="))
    .map((line) => {
      const at = line.indexOf("=");
      return { key: line.slice(0, at).trim(), value: scalarOf(line.slice(at + 1).trim()) };
    })
    .filter(({ key }) => key !== "");

export const printPatchEntries = (entries: ReadonlyArray<Runtime.KeyPatchEntry>) =>
  entries.map(({ key, value }) => `${key} = ${value}`).join("\n");
