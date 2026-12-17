import { Bytes } from "@alloco/contract/pure";
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { keptFamily, keyOf } from "../api/kept.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { sessionDrafts } from "../drafts/sessionDraft.ts";
import { json } from "../test/dom.ts";
import { FileEditor } from "./FileEditor.tsx";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>\n';

/** Answers like a node, recording which file routes the editor read. */
const serve = () => {
  const read: Array<string> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === "/v1/me") return json({ person: { id: "usr_1" } });
    if (url.pathname === "/v1/checks") {
      const { checks }: { checks: ReadonlyArray<unknown> } = await request.json();
      return json({ decisions: checks.map(() => ({ status: "allow", missing: [] })) });
    }
    if (request.method === "PUT") return json({ version: '"2"' });
    read.push(url.pathname.slice(url.pathname.lastIndexOf("/") + 1));
    return new Response(SVG, { headers: { etag: '"1"' } });
  });
  return read;
};

/** Unsaved edits kept from before, made on the SVG as it was read. */
const keep = (path: string, text: string) =>
  sessionDrafts(keptFamily).write(keyOf("usr_1", "unt_1", path), {
    base: { file: { kind: "text", text: SVG, bom: false, eol: "\n" }, version: '"1"' },
    text,
  });

const settle = () => act(async () => vi.advanceTimersByTimeAsync(50));

const press = async (target: Element) => {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  await settle();
};

const named = (role: string, name: string) => {
  const found = [...document.querySelectorAll(role)].find(
    (each) => (each.getAttribute("aria-label") ?? each.textContent?.trim()) === name,
  );
  if (found === undefined) throw new Error(`no ${role} named ${name}`);
  return found;
};

const entries = async () => {
  await press(named("button", "More file actions"));
  return [...document.querySelectorAll("[role^=menuitem]")].map((each) => each.textContent);
};

const fire = async (element: Element | null, type: string) => {
  if (element === null) throw new Error(`nothing to fire ${type} on`);
  await act(async () => {
    element.dispatchEvent(new Event(type));
  });
};

const render = async (path: string, size: number) => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const client = createQueryClient({ retryDelay: 0 });
  client.setQueryData(["me"], { person: { id: "usr_1" } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <FileEditor unit="unt_1" path={path} size={size} onClose={() => {}} onOpen={() => {}} />
      </QueryClientProvider>,
    ),
  );
  await act(async () => {
    await import("../ui/CodeMirrorEditor.tsx");
  });
  await settle();
  return { unmount: () => act(async () => root.unmount()) };
};

describe("a media file", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("shows an image of any size from the media route, never read as text", async () => {
    const read = serve();
    const { unmount } = await render("/data/world/Spawn map.PNG", 40 * Bytes.MiB);
    const image = document.querySelector("img");
    expect(image?.getAttribute("src")).toBe(
      "/v1/units/unt_1/files/media?path=%2Fdata%2Fworld%2FSpawn+map.PNG",
    );
    expect(image?.getAttribute("alt")).toBe("Spawn map.PNG");
    expect(read).toEqual([]);
    expect(document.body.textContent).not.toContain("Too large to edit");
    if (image === null) throw new Error("no image");
    Object.defineProperty(image, "naturalWidth", { value: 640 });
    Object.defineProperty(image, "naturalHeight", { value: 480 });
    await fire(image, "load");
    expect(document.body.textContent).toContain("PNG640 × 48040 MiB");
    expect(await entries()).toEqual(["Download"]);
    await unmount();
  });

  it("draws a tiny texture larger, kept sharp", async () => {
    serve();
    const { unmount } = await render("/data/textures/stone.png", 300);
    const image = document.querySelector("img");
    if (image === null) throw new Error("no image");
    expect(image.style.imageRendering).toBe("");
    Object.defineProperty(image, "naturalWidth", { value: 16 });
    Object.defineProperty(image, "naturalHeight", { value: 16 });
    await fire(image, "load");
    expect(image.style.imageRendering).toBe("pixelated");
    expect(image.style.width).toBe("128px");
    await unmount();
  });

  it("plays video and audio with their controls, and says how long they run", async () => {
    serve();
    const video = await render("/data/replays/final.webm", 5 * Bytes.MiB);
    const player = document.querySelector("video");
    expect(player?.hasAttribute("controls")).toBe(true);
    expect(player?.getAttribute("src")).toContain(
      "/files/media?path=%2Fdata%2Freplays%2Ffinal.webm",
    );
    if (player === null) throw new Error("no video");
    Object.defineProperty(player, "videoWidth", { value: 1920 });
    Object.defineProperty(player, "videoHeight", { value: 1080 });
    Object.defineProperty(player, "duration", { value: 3725.4 });
    await fire(player, "loadedmetadata");
    expect(document.body.textContent).toContain("WEBM1920 × 10801:02:05");
    await video.unmount();

    const audio = await render("/data/music/lobby theme.ogg", 900_000);
    const track = document.querySelector("audio");
    expect(track?.hasAttribute("controls")).toBe(true);
    expect(track?.getAttribute("aria-label")).toBe("lobby theme.ogg");
    if (track === null) throw new Error("no audio");
    Object.defineProperty(track, "duration", { value: 83 });
    await fire(track, "loadedmetadata");
    expect(document.body.textContent).toContain("OGG1:23");
    await audio.unmount();
  });

  it("offers the download instead when the browser cannot show it", async () => {
    serve();
    const { unmount } = await render("/data/broken.mp4", 1000);
    await fire(document.querySelector("video"), "error");
    expect(document.querySelector("video")).toBeNull();
    expect(document.body.textContent).toContain("Cannot preview in browser");
    expect(document.body.textContent).toContain("could not play the file");
    expect(named("button", "Download")).toBeDefined();
    await unmount();
  });

  it("leaves a file it does not know as it was: no preview", async () => {
    const read = serve();
    const { unmount } = await render("/data/clip.mov", 1000);
    expect(document.querySelector("video, img")).toBeNull();
    expect(read).toEqual(["content"]);
    await unmount();
  });

  it("shows an SVG as a picture, its source one menu entry away", async () => {
    const read = serve();
    const { unmount } = await render("/data/logo.svg", SVG.length);
    expect(document.querySelector("img")).not.toBeNull();
    expect(read).toEqual([]);
    expect(await entries()).toEqual(["Download", "Edit source"]);
    await press(named("[role^=menuitem]", "Edit source"));
    await settle();
    expect(document.querySelector("img")).toBeNull();
    expect(read).toEqual(["content"]);
    expect(document.querySelector(".cm-line")?.textContent).toContain("<svg");
    expect(named("button", "Wrap long lines").getAttribute("aria-pressed")).toBe("false");
    expect(await entries()).toEqual(["Find in file", "Download", "Save as…", "Show preview"]);
    await press(named("[role^=menuitem]", "Show preview"));
    expect(document.querySelector("img")).not.toBeNull();
    await unmount();
  });

  it("tells an SVG's size as saved, not as it was opened", async () => {
    serve();
    const mine = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><circle r="1"/></svg>\n`;
    keep("/data/logo.svg", mine);
    const { unmount } = await render("/data/logo.svg", SVG.length);
    expect(document.querySelector("img")).toBeNull();
    await press(named("button", "Save"));
    expect(document.body.textContent).not.toContain("Unsaved");
    await entries();
    await press(named("[role^=menuitem]", "Show preview"));
    expect(document.querySelector("img")).not.toBeNull();
    expect(document.body.textContent).toContain(`SVG${mine.length} B`);
    await unmount();
  });

  it("keeps an SVG's unsaved edits within reach when the file outgrew the editor", async () => {
    const read = serve();
    keep("/data/logo.svg", '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>\n');
    const { unmount } = await render("/data/logo.svg", 9 * Bytes.MiB);
    // Too large to read as text now: the draft is all there is to recover, never the disk's.
    expect(read).toEqual([]);
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector(".cm-content")?.textContent).toContain('<circle r="1"/>');
    expect(document.body.textContent).toContain("This file changed on disk.");
    expect(named("button", "Copy text")).toBeDefined();
    expect(named("button", "Save as…")).toBeDefined();
    expect(named("button", "Discard")).toBeDefined();

    await press(named("button", "Discard"));
    await press(named("button", "Discard changes"));
    expect(document.querySelector("img")).not.toBeNull();
    expect(read).toEqual([]);
    await unmount();
  });

  it("opens a file a save brought back under the limit in the editor again", async () => {
    serve();
    keep("/data/latest.log", "short now\n");
    const { unmount } = await render("/data/latest.log", 9 * Bytes.MiB);
    await press(named("button", "Overwrite"));
    expect(document.body.textContent).not.toContain("Unsaved");
    expect(document.body.textContent).not.toContain("Read-only");
    expect(document.querySelector(".cm-content")).not.toBeNull();
    await unmount();
  });

  it("shows unsaved edits as text whatever the file is named, never behind a player", async () => {
    serve();
    keep("/data/clip.mp4", "not a video yet\n");
    const { unmount } = await render("/data/clip.mp4", SVG.length);
    expect(document.querySelector("video")).toBeNull();
    expect(document.querySelector(".cm-content")?.textContent).toContain("not a video yet");
    await unmount();
  });
});
