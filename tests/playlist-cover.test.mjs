import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { renderPlaylistCover } from "../lib/render-playlist-cover.ts";

const corners = ["#ff0000", "#00ff00", "#0000ff", "#ff00ff"];

/** A logo of plain areas: one colour in each corner shows a missing edge. */
function cornerLogo(width, height) {
  const [w, h] = [width / 2, height / 2];
  const areas = corners.map(
    (colour, i) =>
      `<rect fill="${colour}" x="${(i % 2) * w}" y="${Math.floor(i / 2) * h}" width="${w}" height="${h}"/>`,
  );
  return sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${areas.join("")}</svg>`,
    ),
  )
    .extend({ top: 2, bottom: 2, left: 2, right: 2, background: "#00000000" })
    .png()
    .toBuffer();
}

async function pixels(cover) {
  const { data, info } = await sharp(cover).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, info.channels], [640, 640, 3]);
  return (x, y) => [...data.subarray((y * 640 + x) * 3, (y * 640 + x) * 3 + 3)];
}
const near = (actual, expected) => actual.every((value, i) => Math.abs(value - expected[i]) < 30);

test("the cover shows the whole logo in its own proportions", async () => {
  for (const [width, height] of [
    [600, 120],
    [100, 300],
    [50, 50],
  ]) {
    const cover = await renderPlaylistCover(await cornerLogo(width, height), 2027);
    assert.equal((await sharp(cover).metadata()).format, "jpeg");
    const at = await pixels(cover);
    const ground = at(2, 2);
    const drawn = [];
    for (let y = 0; y < 480; y++)
      for (let x = 0; x < 640; x++) if (!near(at(x, y), ground)) drawn.push([x, y]);
    const [left, right] = [Math.min, Math.max].map((pick) =>
      drawn.reduce((value, [x]) => pick(value, x), 320),
    );
    const [top, bottom] = [Math.min, Math.max].map((pick) =>
      drawn.reduce((value, [, y]) => pick(value, y), 260),
    );
    const ratio = (right - left) / (bottom - top);
    assert.ok(Math.abs(ratio / (width / height) - 1) < 0.05, `${width}x${height}: ${ratio}`);
    assert.ok(left > 40 && right < 600 && top > 40, "the logo keeps a margin");
    assert.ok(right - left > 300 || bottom - top > 300, "the logo fills its box");
    const inset = 8;
    const seen = [
      at(left + inset, top + inset),
      at(right - inset, top + inset),
      at(left + inset, bottom - inset),
      at(right - inset, bottom - inset),
    ];
    seen.forEach((colour, i) => {
      const expected = [1, 3, 5].map((at) => Number.parseInt(corners[i].slice(at, at + 2), 16));
      assert.ok(near(colour, expected), `${width}x${height} ${corners[i]}: ${colour}`);
    });
  }
});

test("a logo with an EXIF orientation looks as it does on the festival page", async () => {
  const upright = await cornerLogo(300, 100);
  // Orientation 6 tells a browser to turn the stored pixels by 90 degrees to the right.
  const stored = await sharp(upright)
    .rotate(-90)
    .withMetadata({ orientation: 6 })
    .webp({ lossless: true })
    .toBuffer();
  assert.equal((await sharp(stored).metadata()).orientation, 6);
  const [expected, actual] = await Promise.all(
    [upright, stored].map(async (logo) => pixels(await renderPlaylistCover(logo, 2027))),
  );
  for (const [x, y] of [
    [2, 2],
    [100, 200],
    [540, 200],
    [100, 320],
    [540, 320],
    [320, 90],
  ])
    assert.ok(near(actual(x, y), expected(x, y)), `${x},${y}: ${actual(x, y)}`);
});

test("the ground contrasts with a transparent logo and continues an opaque one", async () => {
  const shape = (fill, background) =>
    sharp(
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96">${background}` +
          `<circle fill="${fill}" cx="48" cy="48" r="30"/></svg>`,
      ),
    )
      .png()
      .toBuffer();
  const ground = async (logo) => (await pixels(await renderPlaylistCover(logo, 2027)))(2, 2);
  assert.ok(near(await ground(await shape("#fff", "")), [23, 23, 18]));
  assert.ok(near(await ground(await shape("#000", "")), [250, 249, 241]));
  const yellow = await shape("#000", '<path fill="#ffcc00" d="M0 0h96v96H0z"/>');
  assert.ok(near(await ground(yellow), [255, 204, 0]));
  assert.ok(near(await ground(await sharp(yellow).jpeg().toBuffer()), [255, 204, 0]));
  const grey = await sharp(await shape("#fff", '<path d="M0 0h96v96H0z"/>'))
    .toColourspace("b-w")
    .png()
    .toBuffer();
  assert.ok(near(await ground(grey), [0, 0, 0]));
});

test("each edition has its own cover and the result is stable", async () => {
  const logo = await cornerLogo(200, 100);
  const cover = await renderPlaylistCover(logo, 2027);
  assert.deepEqual(await renderPlaylistCover(logo, 2027), cover);
  assert.notDeepEqual(await renderPlaylistCover(logo, 2028), cover);
});

test("a logo below the size of a list thumbnail gives no cover", async () => {
  assert.equal(await renderPlaylistCover(await cornerLogo(12, 6), 2027), null);
});

test("the most detailed logo stays below the 256 KB that Spotify accepts", async () => {
  const noise = await sharp({
    create: {
      width: 700,
      height: 540,
      channels: 3,
      noise: { type: "gaussian", mean: 128, sigma: 60 },
    },
  })
    .png()
    .toBuffer();
  const cover = await renderPlaylistCover(noise, 2027);
  assert.ok(cover.toString("base64").length <= 256 * 1024, `${cover.length} bytes`);
});
