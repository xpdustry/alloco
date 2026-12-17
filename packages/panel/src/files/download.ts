import { fileDownloadHref } from "../api/files.ts";

/** When the page last started downloads, whichever button did. */
const starts: Array<number> = [];

/**
 * Hands the download to the browser: any size streams straight to disk, never held in a Blob.
 * The `download` attribute keeps a refused download (gone, no longer allowed) from navigating
 * away from the panel.
 */
export const downloadAs = (unit: string, path: string, name: string) => {
  starts.push(Date.now());
  const anchor = document.createElement("a");
  anchor.href = fileDownloadHref(unit, path);
  anchor.download = name;
  anchor.click();
};

/** Chromium silently drops what a page starts past ten downloads in a second. */
const BURST = 10;
const BURST_MS = 1_200;

const roomForOne = async () => {
  for (;;) {
    const now = Date.now();
    while (starts[0] !== undefined && now - starts[0] >= BURST_MS) starts.shift();
    const [oldest] = starts;
    if (oldest === undefined || starts.length < BURST) return;
    await new Promise((resolve) => setTimeout(resolve, oldest + BURST_MS - now));
  }
};

let queue = Promise.resolve();

/** Starts every download, after those of earlier calls, as fast as the browser takes them. */
export const downloadAll = (
  unit: string,
  files: ReadonlyArray<{ readonly path: string; readonly name: string }>,
) => {
  queue = queue.then(async () => {
    for (const { path, name } of files) {
      await roomForOne();
      downloadAs(unit, path, name);
    }
  });
};

export const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
