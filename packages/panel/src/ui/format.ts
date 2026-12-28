export const cores = (value: number) => {
  const count = String(Number(value.toFixed(2)));
  return `${count} ${count === "1" ? "core" : "cores"}`;
};

export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

const conjunction = new Intl.ListFormat("en", { type: "conjunction" });

export const listWords = (words: ReadonlyArray<string>) => conjunction.format(words);
