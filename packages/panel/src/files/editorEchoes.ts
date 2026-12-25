export type Echoes = ReadonlyArray<string>;

export const NO_ECHOES: Echoes = [];

const MOST = 32;

export const awaitEcho = (echoes: Echoes, text: string): Echoes => [
  ...echoes.slice(1 - MOST),
  text,
];

export const takeEcho = (echoes: Echoes, text: string): Echoes | null => {
  const at = echoes.lastIndexOf(text);
  return at < 0 ? null : echoes.slice(at + 1);
};
