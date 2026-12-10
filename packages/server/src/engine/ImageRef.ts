/** A reference's repository as Docker's `RepoDigests` spell it: no tag, digest or Docker Hub host. */
export const repositoryOf = (ref: string): string =>
  ref
    .replace(/@.*$/u, "")
    .replace(/:[^/:]*$/u, "")
    .replace(/^(?:index\.)?docker\.io\/(?:library\/)?/u, "");
