/** How many of a list show while a filter may hide some. `total` is text while there is more to load. */
export interface Shown {
  readonly shown: number;
  readonly total: number | string;
}

export const countOf = (shown: number, total: number | string): Shown => ({ shown, total });
