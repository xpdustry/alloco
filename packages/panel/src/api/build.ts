export const watchBuild = (reload: () => void) => {
  let loaded: string | undefined;
  /** Records buildId and reloads the page when the node reports a newer build. Returns true if reloading. */
  return (buildId: string) => {
    loaded ??= buildId;
    if (buildId === loaded) return false;
    reload();
    return true;
  };
};

export type BuildWatch = ReturnType<typeof watchBuild>;

export const pageBuild = watchBuild(() => globalThis.location.reload());
