/** `happy-dom` → `HappyDom`, `@effect/vitest` → `EffectVitest`. */
export const pascalCase = (name: string) =>
  name
    .split(/[@/_.-]/u)
    .filter((part) => part !== "")
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join("");
