export const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

export const typeOf = (value: unknown): string | undefined =>
  isObject(value) && typeof value["type"] === "string" ? value["type"] : undefined;

export const parseJson = (text: string): unknown => {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return undefined;
  }
};
