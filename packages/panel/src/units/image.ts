const shortImage = (image: string) => {
  const [named = image] = image.split("@");
  return named.split("/").at(-1) ?? named;
};

export interface RunsParts {
  readonly recipe: { readonly text: string; readonly hint: string | null } | null;
  readonly image: { readonly text: string; readonly hint: string } | null;
}

const NOTHING: RunsParts = { recipe: null, image: null };

export const runsParts = (recipe: string | undefined, image: string | undefined): RunsParts => {
  if (image === undefined)
    return recipe === undefined ? NOTHING : { recipe: { text: recipe, hint: null }, image: null };
  const short = shortImage(image);
  const repeats =
    recipe !== undefined && short.split(":")[0]?.toLowerCase() === recipe.toLowerCase();
  if (repeats) return { recipe: { text: recipe, hint: image }, image: null };
  return {
    recipe: recipe === undefined ? null : { text: recipe, hint: null },
    image: { text: short, hint: image },
  };
};
