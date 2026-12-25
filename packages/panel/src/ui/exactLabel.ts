import { jsonText } from "../browser/jsonText.ts";

/** Quotes text whose spaces a page would swallow, so that "a" and " a" do not look the same. */
export const exactLabel = (text: string) =>
  text === text.trim().replace(/\s+/gu, " ") && !text.startsWith('"')
    ? text
    : jsonText(text)
        .replace(/[^\S ]/gu, (space) => `\\u${space.charCodeAt(0).toString(16).padStart(4, "0")}`)
        .replaceAll(" ", "\u00a0");
