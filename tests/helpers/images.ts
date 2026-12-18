import sharp from 'sharp';

/** Solid-colour PNG. */
export async function solidPng(width: number, height: number, rgb: [number, number, number] = [255, 255, 255]): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 4, background: { r: rgb[0], g: rgb[1], b: rgb[2], alpha: 1 } } })
    .png()
    .toBuffer();
}

/** Decodes a PNG to raw RGBA, applies `paint`, and re-encodes. */
export async function editPng(png: Buffer, paint: (data: Buffer, width: number, height: number) => void): Promise<Buffer> {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  paint(data, info.width, info.height);
  return sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).png().toBuffer();
}

/** Paints an opaque black rectangle. */
export function fillRect(x: number, y: number, w: number, h: number) {
  return (data: Buffer, width: number) => {
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) {
        const i = (yy * width + xx) * 4;
        data[i] = 0; data[i + 1] = 0; data[i + 2] = 0; data[i + 3] = 255;
      }
    }
  };
}
