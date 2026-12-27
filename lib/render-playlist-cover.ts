import sharp from "sharp";
import { textLayer } from "./render-social-preview.ts";

const size = 640;
const logoBox = { width: 520, height: 400 };
const dark = "#171712";
const light = "#faf9f1";

const needsDark = (red: number, green: number, blue: number) =>
  0.2126 * red + 0.7152 * green + 0.0722 * blue > 128;

/** A logo without transparency continues in its corner colour, any other one gets the ground it contrasts with. */
async function coverColours(logo: Buffer) {
  const { isOpaque } = await sharp(logo).stats();
  const pixels = await sharp(logo).ensureAlpha().resize(64, 64, { fit: "fill" }).raw().toBuffer();
  if (isOpaque) {
    const [r, g, b] = pixels;
    return { background: { r, g, b }, text: needsDark(r, g, b) ? dark : light };
  }
  const sum = [0, 0, 0];
  let visible = 0;
  for (let index = 0; index < pixels.length; index += 4) {
    const alpha = pixels[index + 3];
    visible += alpha;
    for (const channel of [0, 1, 2]) sum[channel] += pixels[index + channel] * alpha;
  }
  const [r, g, b] = sum.map((total) => total / visible);
  return needsDark(r, g, b) ? { background: dark, text: light } : { background: light, text: dark };
}

/** A square JPEG with the whole logo above the edition year. Null: the logo is too small to be recognized. */
export async function renderPlaylistCover(file: Buffer, year: number): Promise<Buffer | null> {
  const { width, height, orientation = 1 } = await sharp(file).metadata();
  // Playlist lists show a cover at about this size.
  if (Math.max(width, height) < 48) return null;
  // A browser turns the logo as its EXIF data says. The cover carries no such data.
  const logo = orientation > 1 ? await sharp(file).autoOrient().png().toBuffer() : file;
  const { background, text } = await coverColours(logo);
  const mark = await sharp(logo)
    .resize({ ...logoBox, fit: "inside" })
    .png()
    .toBuffer({ resolveWithObject: true });
  const label = await textLayer(String(year), 90, text, 510, 70, 260);
  const { width: labelWidth } = await sharp(label.input).metadata();
  const centre = (length: number, space: number) => Math.round((space - length) / 2);
  return sharp({ create: { width: size, height: size, channels: 3, background } })
    .composite([
      {
        input: mark.data,
        left: centre(mark.info.width, size),
        top: 60 + centre(mark.info.height, logoBox.height),
      },
      { ...label, left: centre(labelWidth, size) },
    ])
    .jpeg({ quality: 85 })
    .toBuffer();
}
