import { fileDownloadHref } from "../api/files.ts";

/**
 * Hands the download to the browser: any size streams straight to disk, never held in a Blob.
 * The `download` attribute keeps a refused download (gone, no longer allowed) from navigating
 * away from the panel.
 */
export const downloadAs = (unit: string, path: string, name: string) => {
  const anchor = document.createElement("a");
  anchor.href = fileDownloadHref(unit, path);
  anchor.download = name;
  anchor.click();
};

export const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
