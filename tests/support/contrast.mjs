export function contrastRatio(...colors) {
  const [darker, lighter] = colors
    .map((color) =>
      color.reduce((sum, channel, index) => {
        const value = channel / 255;
        const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        return sum + linear * [0.2126, 0.7152, 0.0722][index];
      }, 0),
    )
    .sort((a, b) => a - b);
  return (lighter + 0.05) / (darker + 0.05);
}

export async function textContrast(locator) {
  const colors = await locator.evaluate((element) => {
    const channels = (color) => color.match(/[\d.]+/g).map(Number);
    const layers = [];
    for (let node = element; node; node = node.parentElement) {
      const [r, g, b, alpha = 1] = channels(getComputedStyle(node).backgroundColor);
      layers.push({ rgb: [r, g, b], alpha });
      if (alpha === 1) break;
    }
    const background = layers.reduceRight(
      (base, { rgb, alpha }) =>
        rgb.map((value, index) => value * alpha + base[index] * (1 - alpha)),
      [255, 255, 255],
    );
    return [channels(getComputedStyle(element).color).slice(0, 3), background];
  });
  return contrastRatio(...colors);
}

// Reads rendered pixels: a neighbouring element can cover a frame that the computed style promises.
export async function focusFrameContrast(page, locator) {
  await locator.evaluate((element) => element.scrollIntoView({ block: "center" }));
  const reach = 8;
  const box = await locator.boundingBox();
  const clip = {
    x: Math.round(box.x) - reach,
    y: Math.round(box.y) - reach,
    width: Math.round(box.width) + 2 * reach,
    height: Math.round(box.height) + 2 * reach,
  };
  const image = (await page.screenshot({ clip })).toString("base64");
  const { frame, lines } = await locator.evaluate(
    async (element, { image, depth }) => {
      const response = await fetch(`data:image/png;base64,${image}`);
      const bitmap = await createImageBitmap(await response.blob());
      const { width, height } = bitmap;
      const context = new OffscreenCanvas(width, height).getContext("2d");
      context.drawImage(bitmap, 0, 0);
      const [x, y] = [Math.floor(width / 2), Math.floor(height / 2)];
      const acrossEdge = {
        top: [x, 0, 1, depth],
        right: [width - depth, y, depth, 1],
        bottom: [x, height - depth, 1, depth],
        left: [0, y, depth, 1],
      };
      return {
        frame: getComputedStyle(element).outlineColor.match(/\d+/g).map(Number),
        lines: Object.entries(acrossEdge).map(([side, area]) => {
          const { data } = context.getImageData(...area);
          return [
            side,
            Array.from({ length: depth }, (_, i) => Array.from(data.subarray(i * 4, i * 4 + 3))),
          ];
        }),
      };
    },
    { image, depth: 2 * reach },
  );
  return lines.map(([side, line]) => {
    const isFrame = (color) => String(color) === String(frame);
    const start = line.findIndex(isFrame);
    if (start < 0) return [side, 0];
    const neighbours = [line[start - 1], line[line.findLastIndex(isFrame) + 1]];
    return [side, Math.min(...neighbours.map((color) => contrastRatio(frame, color)))];
  });
}
