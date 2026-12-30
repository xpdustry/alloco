/**
 * Images, audio and video open as themselves in the Files tab, read through the node's media
 * route under the panel's own policy; a file opened on its own runs no script.
 */
import * as NodeZlib from "node:zlib";

import { expect } from "@playwright/test";

import { assertCleanLayout, test, waitUntilSettled } from "./visualHelpers.ts";

const FOLDER = "/data/media";
const IMAGE = `${FOLDER}/server-icon.png`;
const AUDIO = `${FOLDER}/lobby theme.wav`;
const BROKEN = `${FOLDER}/broken.mp4`;
const SVG = `${FOLDER}/logo.svg`;

const chunk = (type: string, data: Buffer) => {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const sized = Buffer.alloc(4);
  sized.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(NodeZlib.crc32(body));
  return Buffer.concat([sized, body, crc]);
};

/** A `width` × `height` RGBA PNG, a disc on a transparent ground. */
const png = (width: number, height: number) => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = y * (width * 4 + 1) + 1 + x * 4;
      const inside = Math.hypot(x - width / 2, y - height / 2) < Math.min(width, height) / 2;
      rows.set([240, 120, 40, inside ? 255 : 0], at);
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", NodeZlib.deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};

/** `seconds` of an 8 kHz, 8-bit mono tone. */
const wav = (seconds: number) => {
  const rate = 8000;
  const samples = Buffer.alloc(rate * seconds);
  for (let index = 0; index < samples.length; index++) {
    samples[index] = 128 + Math.round(60 * Math.sin((index / rate) * 2 * Math.PI * 440));
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + samples.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36);
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
};

test.beforeAll(async ({ node }) => {
  await node.call("POST", `/api/units/${node.paper}/files/mkdir`, { path: FOLDER });
  await node.write(IMAGE, png(64, 48));
  await node.write(AUDIO, wav(2));
  await node.write(BROKEN, Buffer.from("not a video at all"));
  await node.write(
    SVG,
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="orange"/><script>document.title = "ran"</script></svg>',
  );
});

test("shows an image, plays audio, and offers a download for what will not play", async ({
  page,
  node,
}) => {
  const openFile = (file: string) =>
    page.goto(`${node.paperPath}/files?file=${encodeURIComponent(file)}`);
  await openFile(IMAGE);
  const image = page.getByRole("img", { name: "server-icon.png" });
  await expect(image).toBeVisible();
  // Decoded through the panel's policy, not just placed.
  await expect.poll(() => image.evaluate((each: HTMLImageElement) => each.naturalWidth)).toBe(64);
  await expect(page.getByText("64 × 48", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Download", exact: true })).toBeVisible();
  await waitUntilSettled(page);
  await assertCleanLayout(page, "image at 1440");

  await openFile(AUDIO);
  const audio = page.locator("audio").and(page.getByLabel("lobby theme.wav"));
  await expect(audio).toBeVisible();
  await expect(page.getByText("0:02", { exact: true })).toBeVisible();
  // A player seeks by range.
  const seeked = await page.request.get(
    `/api/units/${node.paper}/files/media?path=${encodeURIComponent(AUDIO)}`,
    { headers: { range: "bytes=44-99" } },
  );
  expect(seeked.status()).toBe(206);
  expect(seeked.headers()["content-range"]).toBe(`bytes 44-99/${44 + 16000}`);

  await openFile(BROKEN);
  await expect(page.getByText("Cannot preview in browser")).toBeVisible();
  await expect(page.getByRole("button", { name: "Download", exact: true })).toBeVisible();
});

test("shows an SVG as a picture that runs no script, its source a menu entry away", async ({
  page,
  node,
  problems,
}) => {
  await page.goto(`${node.paperPath}/files?file=${encodeURIComponent(SVG)}`);
  const picture = page.getByRole("img", { name: "logo.svg" });
  await expect(picture).toBeVisible();
  await page.getByRole("button", { name: "More file actions" }).click();
  await page.getByRole("menuitem", { name: "Edit source" }).click();
  await expect(page.getByRole("textbox", { name: `Contents of ${SVG}` })).toContainText("<svg");

  // Opened on its own, from the panel's origin, the file is sandboxed.
  const dialogs: Array<string> = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  const response = await page.goto(
    `/api/units/${node.paper}/files/media?path=${encodeURIComponent(SVG)}`,
  );
  expect(response?.headers()["content-security-policy"]).toMatch(/^sandbox;/u);
  await page.waitForLoadState("load");
  expect(await page.title()).not.toBe("ran");
  expect(dialogs).toEqual([]);
  // The browser says so, once or more; that refusal is the point, not a problem. Leave the file
  // first, so no later report of it lands after the count.
  await page.goto("about:blank");
  const refused = (each: string) =>
    each.includes(
      "the document's frame is sandboxed and the 'allow-scripts' permission is not set",
    );
  expect(problems.filter(refused), problems.join("\n")).not.toEqual([]);
  const others = problems.filter((each) => !refused(each));
  problems.splice(0, problems.length, ...others);
});

test("fits an image and its actions on a phone @phone", async ({ page, node }) => {
  await page.goto(`${node.paperPath}/files?file=${encodeURIComponent(IMAGE)}`);
  const image = page.getByRole("img", { name: "server-icon.png" });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((each: HTMLImageElement) => each.naturalWidth)).toBe(64);
  await expect(page.getByRole("button", { name: "Download", exact: true })).toBeInViewport();
  await waitUntilSettled(page);
  await assertCleanLayout(page, "image on a phone");
});
