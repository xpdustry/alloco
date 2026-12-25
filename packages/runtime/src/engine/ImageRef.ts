/** The repository of a reference, without its tag, digest or Docker Hub host. */
export const repositoryOf = (ref: string): string =>
  ref
    .replace(/@.*$/u, "")
    .replace(/:[^/:]*$/u, "")
    .replace(/^(?:index\.)?docker\.io\/(?:library\/)?/u, "");
