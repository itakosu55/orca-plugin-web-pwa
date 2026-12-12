import zlib from "node:zlib";

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_DIMENSION = 2048;
const MAX_RGBA_BYTES = 16 * 1024 * 1024;

export interface PngDimensions {
  width: number;
  height: number;
}

export interface DecodedPng {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export interface DerivedPwaIconSet {
  icon192: Buffer;
  icon512: Buffer;
  iconMaskable512: Buffer;
  appleTouchIcon: Buffer;
  faviconIco: Buffer;
  sizes: {
    icon192: string;
    icon512: string;
    iconMaskable512: string;
    appleTouchIcon: string;
  };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(typeBytes: Uint8Array, data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < typeBytes.length; i += 1) {
    c = CRC_TABLE[(c ^ typeBytes[i]) & 0xff] ^ (c >>> 8);
  }
  for (let i = 0; i < data.length; i += 1) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBytes.copy(out, 4);
  if (data.length > 0) {
    out.set(data, 8);
  }
  out.writeUInt32BE(crc32(typeBytes, data), 8 + data.length);
  return out;
}

/**
 * Reads width and height from a PNG IHDR chunk, returning null if invalid.
 */
export function readPngDimensions(buf: Buffer): PngDimensions | null {
  // Minimum PNG with complete 13-byte IHDR chunk + 4-byte CRC is 33 bytes
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }
  const ihdrLen = buf.readUInt32BE(8);
  const ihdrType = buf.toString("ascii", 12, 16);
  if (ihdrLen !== 13 || ihdrType !== "IHDR") {
    return null;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (
    width === 0 ||
    height === 0 ||
    width > MAX_PNG_DIMENSION ||
    height > MAX_PNG_DIMENSION ||
    width * height * 4 > MAX_RGBA_BYTES
  ) {
    return null;
  }
  return { width, height };
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterScanlines(
  raw: Uint8Array,
  rawOffset: number,
  width: number,
  height: number,
  bpp: number,
  stride: number
): { data: Uint8Array; bytesConsumed: number } {
  const out = new Uint8Array(height * stride);
  let pos = rawOffset;

  for (let y = 0; y < height; y += 1) {
    if (pos >= raw.length) {
      throw new Error("Truncated PNG scanline data");
    }
    const filter = raw[pos];
    pos += 1;
    if (pos + stride > raw.length) {
      throw new Error("Truncated PNG scanline row");
    }

    const rowOutOffset = y * stride;
    const prevOutOffset = (y - 1) * stride;

    for (let x = 0; x < stride; x += 1) {
      const val = raw[pos + x];
      const left = x >= bpp ? out[rowOutOffset + x - bpp] : 0;
      const up = y > 0 ? out[prevOutOffset + x] : 0;
      const upLeft = y > 0 && x >= bpp ? out[prevOutOffset + x - bpp] : 0;

      let recon: number;
      switch (filter) {
        case 0:
          recon = val;
          break;
        case 1:
          recon = (val + left) & 0xff;
          break;
        case 2:
          recon = (val + up) & 0xff;
          break;
        case 3:
          recon = (val + ((left + up) >> 1)) & 0xff;
          break;
        case 4:
          recon = (val + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          throw new Error(`Unsupported PNG filter type: ${filter}`);
      }
      out[rowOutOffset + x] = recon;
    }
    pos += stride;
  }

  return { data: out, bytesConsumed: pos - rawOffset };
}

function samplesPerPixel(colorType: number): number {
  switch (colorType) {
    case 0:
    case 3:
      return 1;
    case 2:
      return 3;
    case 4:
      return 2;
    case 6:
      return 4;
    default:
      throw new Error(`Unsupported PNG color type: ${colorType}`);
  }
}

function isValidColorAndDepth(colorType: number, bitDepth: number): boolean {
  switch (colorType) {
    case 0:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
    default:
      return false;
  }
}

function readSampleRaw(
  row: Uint8Array,
  rowOffset: number,
  pixelIndex: number,
  channelIndex: number,
  spp: number,
  bitDepth: number
): number {
  const sampleIdx = pixelIndex * spp + channelIndex;
  if (bitDepth === 8) {
    return row[rowOffset + sampleIdx];
  }
  if (bitDepth === 16) {
    const pos = rowOffset + sampleIdx * 2;
    return (row[pos] << 8) | row[pos + 1];
  }
  const samplesPerByte = 8 / bitDepth;
  const byteVal = row[rowOffset + Math.floor(sampleIdx / samplesPerByte)];
  const shift = 8 - bitDepth * ((sampleIdx % samplesPerByte) + 1);
  const mask = (1 << bitDepth) - 1;
  return (byteVal >> shift) & mask;
}

function readSample(
  row: Uint8Array,
  rowOffset: number,
  pixelIndex: number,
  channelIndex: number,
  spp: number,
  bitDepth: number
): number {
  const raw = readSampleRaw(row, rowOffset, pixelIndex, channelIndex, spp, bitDepth);
  return bitDepth === 16 ? raw >> 8 : raw;
}

function writePixelToRgba(
  rgba: Uint8Array,
  dstPixelIdx: number,
  row: Uint8Array,
  rowOffset: number,
  srcPixelIdx: number,
  colorType: number,
  bitDepth: number,
  palette: Uint8Array | null,
  trns: Uint8Array | null
): void {
  const spp = samplesPerPixel(colorType);
  const outIdx = dstPixelIdx * 4;

  if (colorType === 6) {
    rgba[outIdx] = readSample(row, rowOffset, srcPixelIdx, 0, spp, bitDepth);
    rgba[outIdx + 1] = readSample(row, rowOffset, srcPixelIdx, 1, spp, bitDepth);
    rgba[outIdx + 2] = readSample(row, rowOffset, srcPixelIdx, 2, spp, bitDepth);
    rgba[outIdx + 3] = readSample(row, rowOffset, srcPixelIdx, 3, spp, bitDepth);
    return;
  }

  if (colorType === 2) {
    const rRaw = readSampleRaw(row, rowOffset, srcPixelIdx, 0, spp, bitDepth);
    const gRaw = readSampleRaw(row, rowOffset, srcPixelIdx, 1, spp, bitDepth);
    const bRaw = readSampleRaw(row, rowOffset, srcPixelIdx, 2, spp, bitDepth);
    let a = 255;
    if (trns && trns.length >= 6) {
      const tr = (trns[0] << 8) | trns[1];
      const tg = (trns[2] << 8) | trns[3];
      const tb = (trns[4] << 8) | trns[5];
      if (rRaw === tr && gRaw === tg && bRaw === tb) {
        a = 0;
      }
    }
    rgba[outIdx] = bitDepth === 16 ? rRaw >> 8 : rRaw;
    rgba[outIdx + 1] = bitDepth === 16 ? gRaw >> 8 : gRaw;
    rgba[outIdx + 2] = bitDepth === 16 ? bRaw >> 8 : bRaw;
    rgba[outIdx + 3] = a;
    return;
  }

  if (colorType === 3) {
    if (!palette) {
      throw new Error("Indexed PNG missing PLTE chunk");
    }
    const idx = readSample(row, rowOffset, srcPixelIdx, 0, spp, bitDepth);
    const pOff = idx * 3;
    rgba[outIdx] = pOff < palette.length ? palette[pOff] : 0;
    rgba[outIdx + 1] = pOff + 1 < palette.length ? palette[pOff + 1] : 0;
    rgba[outIdx + 2] = pOff + 2 < palette.length ? palette[pOff + 2] : 0;
    rgba[outIdx + 3] = trns && idx < trns.length ? trns[idx] : 255;
    return;
  }

  if (colorType === 0) {
    const rawVal = readSampleRaw(row, rowOffset, srcPixelIdx, 0, spp, bitDepth);
    const maxVal = bitDepth === 16 ? 65535 : (1 << bitDepth) - 1;
    const gray =
      bitDepth === 8 ? rawVal : bitDepth === 16 ? rawVal >> 8 : Math.round((rawVal * 255) / maxVal);
    let a = 255;
    if (trns && trns.length >= 2) {
      const tGray = (trns[0] << 8) | trns[1];
      if (rawVal === tGray) {
        a = 0;
      }
    }
    rgba[outIdx] = gray;
    rgba[outIdx + 1] = gray;
    rgba[outIdx + 2] = gray;
    rgba[outIdx + 3] = a;
    return;
  }

  // colorType === 4 (grayscale + alpha)
  const gray = readSample(row, rowOffset, srcPixelIdx, 0, spp, bitDepth);
  const alpha = readSample(row, rowOffset, srcPixelIdx, 1, spp, bitDepth);
  rgba[outIdx] = gray;
  rgba[outIdx + 1] = gray;
  rgba[outIdx + 2] = gray;
  rgba[outIdx + 3] = alpha;
}

const ADAM7_PASSES: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2]
];

/**
 * Decodes a PNG buffer into 8-bit RGBA pixel data.
 */
export function decodePngRgba(buf: Buffer): DecodedPng {
  const dims = readPngDimensions(buf);
  if (!dims) {
    throw new Error("Invalid PNG header");
  }
  const { width, height } = dims;
  const bitDepth = buf[24];
  const colorType = buf[25];
  const compression = buf[26];
  const filterMethod = buf[27];
  const interlace = buf[28];

  if (compression !== 0 || filterMethod !== 0) {
    throw new Error("Unsupported PNG compression or filter method");
  }
  if (!isValidColorAndDepth(colorType, bitDepth)) {
    throw new Error(`Unsupported PNG colorType=${colorType} bitDepth=${bitDepth}`);
  }
  if (interlace !== 0 && interlace !== 1) {
    throw new Error(`Unsupported PNG interlace method: ${interlace}`);
  }

  let offset = 8;
  const idatChunks: Buffer[] = [];
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  let hasIend = false;

  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`Truncated PNG chunk ${type}`);
    }
    if (type === "IDAT") {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "PLTE") {
      palette = buf.subarray(dataStart, dataEnd);
    } else if (type === "tRNS") {
      trns = buf.subarray(dataStart, dataEnd);
    } else if (type === "IEND") {
      if (len !== 0) {
        throw new Error("Invalid PNG IEND chunk length");
      }
      hasIend = true;
      break;
    }
    offset = dataEnd + 4;
  }

  if (!hasIend) {
    throw new Error("PNG missing IEND chunk");
  }
  if (idatChunks.length === 0) {
    throw new Error("PNG missing IDAT chunks");
  }

  const spp = samplesPerPixel(colorType);
  const bitsPerPixel = spp * bitDepth;
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  let expectedInflatedBytes = 0;
  if (interlace === 0) {
    const stride = Math.ceil((width * bitsPerPixel) / 8);
    expectedInflatedBytes = height * (1 + stride);
  } else {
    for (const [x0, y0, dx, dy] of ADAM7_PASSES) {
      if (x0 >= width || y0 >= height) continue;
      const passW = Math.ceil((width - x0) / dx);
      const passH = Math.ceil((height - y0) / dy);
      const stride = Math.ceil((passW * bitsPerPixel) / 8);
      expectedInflatedBytes += passH * (1 + stride);
    }
  }
  const decompressed = zlib.inflateSync(Buffer.concat(idatChunks), {
    maxOutputLength: expectedInflatedBytes
  });
  if (decompressed.length < expectedInflatedBytes) {
    throw new Error("Truncated decompressed PNG scanline data");
  }
  const rgba = new Uint8Array(width * height * 4);

  if (interlace === 0) {
    const stride = Math.ceil((width * bitsPerPixel) / 8);
    const { data } = unfilterScanlines(decompressed, 0, width, height, bpp, stride);
    for (let y = 0; y < height; y += 1) {
      const rowOffset = y * stride;
      for (let x = 0; x < width; x += 1) {
        writePixelToRgba(rgba, y * width + x, data, rowOffset, x, colorType, bitDepth, palette, trns);
      }
    }
  } else {
    let rawOffset = 0;
    for (const [x0, y0, dx, dy] of ADAM7_PASSES) {
      if (x0 >= width || y0 >= height) {
        continue;
      }
      const passW = Math.ceil((width - x0) / dx);
      const passH = Math.ceil((height - y0) / dy);
      const stride = Math.ceil((passW * bitsPerPixel) / 8);
      const { data, bytesConsumed } = unfilterScanlines(
        decompressed,
        rawOffset,
        passW,
        passH,
        bpp,
        stride
      );
      rawOffset += bytesConsumed;
      for (let py = 0; py < passH; py += 1) {
        const y = y0 + py * dy;
        const rowOffset = py * stride;
        for (let px = 0; px < passW; px += 1) {
          const x = x0 + px * dx;
          writePixelToRgba(
            rgba,
            y * width + x,
            data,
            rowOffset,
            px,
            colorType,
            bitDepth,
            palette,
            trns
          );
        }
      }
    }
  }

  return { width, height, rgba };
}

/**
 * Encodes 8-bit RGBA pixels into a PNG buffer using Sub row filtering.
 */
export function encodePngRgba(width: number, height: number, rgba: Uint8Array): Buffer {
  if (rgba.length !== width * height * 4) {
    throw new Error("RGBA buffer size mismatch");
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // non-interlaced

  const stride = width * 4;
  const filtered = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    const srcRow = y * stride;
    const dstRow = y * (1 + stride);
    filtered[dstRow] = 1; // Sub filter
    for (let x = 0; x < stride; x += 1) {
      const left = x >= 4 ? rgba[srcRow + x - 4] : 0;
      filtered[dstRow + 1 + x] = (rgba[srcRow + x] - left) & 0xff;
    }
  }

  const compressed = zlib.deflateSync(filtered, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", compressed),
    makeChunk("IEND", Buffer.alloc(0))
  ]);
}

/**
 * Wraps a single PNG icon (e.g., 32x32) inside a standard PNG-in-ICO container.
 */
export function encodeIcoFromPng(pngBuf: Buffer, width: number, height: number): Buffer {
  if (!Number.isInteger(width) || width < 1 || width > 256) {
    throw new Error(`Invalid ICO width: ${width}`);
  }
  if (!Number.isInteger(height) || height < 1 || height > 256) {
    throw new Error(`Invalid ICO height: ${height}`);
  }

  const out = Buffer.alloc(22 + pngBuf.length);
  out.writeUInt16LE(0, 0); // reserved
  out.writeUInt16LE(1, 2); // type 1 = ICO
  out.writeUInt16LE(1, 4); // count = 1 image
  out[6] = width === 256 ? 0 : width;
  out[7] = height === 256 ? 0 : height;
  out[8] = 0; // color palette count
  out[9] = 0; // reserved
  out.writeUInt16LE(1, 10); // color planes
  out.writeUInt16LE(32, 12); // bits per pixel
  out.writeUInt32LE(pngBuf.length >>> 0, 14); // bytesInRes
  out.writeUInt32LE(22, 18); // imageOffset
  pngBuf.copy(out, 22);
  return out;
}

function isRgba8Png(buf: Buffer): boolean {
  return buf.length >= 26 && buf[24] === 8 && buf[25] === 6;
}

function assertValidPngChunkCrcs(buf: Buffer): void {
  let offset = 8;
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const typeBytes = buf.subarray(offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) {
      throw new Error("Truncated PNG chunk");
    }
    const expectedCrc = crc32(typeBytes, buf.subarray(dataStart, dataEnd));
    const actualCrc = buf.readUInt32BE(dataEnd);
    if (actualCrc !== expectedCrc) {
      throw new Error(`PNG chunk ${typeBytes.toString("ascii")} CRC mismatch`);
    }
    if (typeBytes.toString("ascii") === "IEND") {
      return;
    }
    offset = dataEnd + 4;
  }
  throw new Error("PNG missing IEND chunk");
}

function selectRgba8PngForIco(sourceBuffer: Buffer, decoded: DecodedPng): Buffer {
  assertValidPngChunkCrcs(sourceBuffer);
  if (isRgba8Png(sourceBuffer)) {
    return sourceBuffer;
  }
  return encodePngRgba(decoded.width, decoded.height, decoded.rgba);
}

/**
 * Validates a PNG buffer (1..256px) and wraps it as a 32bpp RGBA8 PNG-in-ICO container.
 */
export function wrapPngAsIco(pngBuf: Buffer): Buffer {
  const decoded = decodePngRgba(pngBuf);
  if (decoded.width < 1 || decoded.width > 256 || decoded.height < 1 || decoded.height > 256) {
    throw new Error(`PNG dimensions ${decoded.width}x${decoded.height} exceed ICO 256x256 limit`);
  }
  return encodeIcoFromPng(selectRgba8PngForIco(pngBuf, decoded), decoded.width, decoded.height);
}

function buildFaviconIcoFromDecoded(sourceBuffer: Buffer, decoded: DecodedPng): Buffer {
  if (decoded.width === 32 && decoded.height === 32) {
    return encodeIcoFromPng(selectRgba8PngForIco(sourceBuffer, decoded), 32, 32);
  }
  const icon32 = encodePngRgba(32, 32, fitContainRgba(decoded.rgba, decoded.width, decoded.height, 32));
  return encodeIcoFromPng(icon32, 32, 32);
}

/**
 * Decodes any valid PNG buffer, fits it into a 32x32 PNG, and wraps it as a standard ICO.
 */
export function buildFaviconIcoFromPng(sourceBuffer: Buffer): Buffer {
  const decoded = decodePngRgba(sourceBuffer);
  return buildFaviconIcoFromDecoded(sourceBuffer, decoded);
}

/**
 * Resizes RGBA pixels with premultiplied-alpha box averaging (downscale) / bilinear (upscale).
 */
export function resizeRgba(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): Uint8Array {
  if (srcW === dstW && srcH === dstH) {
    return new Uint8Array(src);
  }
  const dst = new Uint8Array(dstW * dstH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;

  if (scaleX >= 1 && scaleY >= 1) {
    // Premultiplied area averaging for crisp downscaling without dark edge halos
    for (let dy = 0; dy < dstH; dy += 1) {
      const sy0 = dy * scaleY;
      const sy1 = (dy + 1) * scaleY;
      const iy0 = Math.floor(sy0);
      const iy1 = Math.min(srcH - 1, Math.floor(sy1 - 1e-6));

      for (let dx = 0; dx < dstW; dx += 1) {
        const sx0 = dx * scaleX;
        const sx1 = (dx + 1) * scaleX;
        const ix0 = Math.floor(sx0);
        const ix1 = Math.min(srcW - 1, Math.floor(sx1 - 1e-6));

        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let aSum = 0;
        let weightSum = 0;

        for (let sy = iy0; sy <= iy1; sy += 1) {
          const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
          if (wy <= 0) continue;
          for (let sx = ix0; sx <= ix1; sx += 1) {
            const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
            if (wx <= 0) continue;
            const w = wx * wy;
            const idx = (sy * srcW + sx) * 4;
            const a = src[idx + 3] / 255;
            rSum += src[idx] * a * w;
            gSum += src[idx + 1] * a * w;
            bSum += src[idx + 2] * a * w;
            aSum += src[idx + 3] * w;
            weightSum += w;
          }
        }

        const outIdx = (dy * dstW + dx) * 4;
        if (weightSum <= 0 || aSum <= 0) {
          dst[outIdx + 3] = 0;
          continue;
        }
        const aOut = aSum / weightSum;
        const aNorm = aOut / 255;
        dst[outIdx] = Math.min(255, Math.round(rSum / (weightSum * aNorm)));
        dst[outIdx + 1] = Math.min(255, Math.round(gSum / (weightSum * aNorm)));
        dst[outIdx + 2] = Math.min(255, Math.round(bSum / (weightSum * aNorm)));
        dst[outIdx + 3] = Math.min(255, Math.round(aOut));
      }
    }
    return dst;
  }

  // Bilinear interpolation with premultiplied alpha
  for (let dy = 0; dy < dstH; dy += 1) {
    const fy = ((dy + 0.5) * srcH) / dstH - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(fy)));
    const y1 = Math.max(0, Math.min(srcH - 1, y0 + 1));
    const ty = Math.max(0, Math.min(1, fy - y0));

    for (let dx = 0; dx < dstW; dx += 1) {
      const fx = ((dx + 0.5) * srcW) / dstW - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(fx)));
      const x1 = Math.max(0, Math.min(srcW - 1, x0 + 1));
      const tx = Math.max(0, Math.min(1, fx - x0));

      const w00 = (1 - tx) * (1 - ty);
      const w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty;
      const w11 = tx * ty;

      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;

      const a00 = src[i00 + 3] / 255;
      const a10 = src[i10 + 3] / 255;
      const a01 = src[i01 + 3] / 255;
      const a11 = src[i11 + 3] / 255;

      const aOut = src[i00 + 3] * w00 + src[i10 + 3] * w10 + src[i01 + 3] * w01 + src[i11 + 3] * w11;
      const outIdx = (dy * dstW + dx) * 4;
      if (aOut <= 0.01) {
        dst[outIdx + 3] = 0;
        continue;
      }
      const rPre = src[i00] * a00 * w00 + src[i10] * a10 * w10 + src[i01] * a01 * w01 + src[i11] * a11 * w11;
      const gPre =
        src[i00 + 1] * a00 * w00 +
        src[i10 + 1] * a10 * w10 +
        src[i01 + 1] * a01 * w01 +
        src[i11 + 1] * a11 * w11;
      const bPre =
        src[i00 + 2] * a00 * w00 +
        src[i10 + 2] * a10 * w10 +
        src[i01 + 2] * a01 * w01 +
        src[i11 + 2] * a11 * w11;

      const aNorm = aOut / 255;
      dst[outIdx] = Math.min(255, Math.round(rPre / aNorm));
      dst[outIdx + 1] = Math.min(255, Math.round(gPre / aNorm));
      dst[outIdx + 2] = Math.min(255, Math.round(bPre / aNorm));
      dst[outIdx + 3] = Math.min(255, Math.round(aOut));
    }
  }
  return dst;
}

type Rgb = readonly [number, number, number];

function parseHexRgb(hex: string): Rgb {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3 || clean.length === 4) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return [r, g, b];
  }
  if (clean.length === 6 || clean.length === 8) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return [r, g, b];
  }
  return [11, 17, 32];
}

function fitContainRgba(
  rgba: Uint8Array,
  srcW: number,
  srcH: number,
  targetSize: number
): Uint8Array {
  if (srcW === targetSize && srcH === targetSize) {
    return new Uint8Array(rgba);
  }
  const scale = Math.min(targetSize / srcW, targetSize / srcH);
  const fitW = Math.max(1, Math.min(targetSize, Math.round(srcW * scale)));
  const fitH = Math.max(1, Math.min(targetSize, Math.round(srcH * scale)));
  const resized = resizeRgba(rgba, srcW, srcH, fitW, fitH);
  if (fitW === targetSize && fitH === targetSize) {
    return resized;
  }
  const out = new Uint8Array(targetSize * targetSize * 4);
  const ox = Math.floor((targetSize - fitW) / 2);
  const oy = Math.floor((targetSize - fitH) / 2);
  for (let y = 0; y < fitH; y += 1) {
    const srcRow = y * fitW * 4;
    const dstRow = ((y + oy) * targetSize + ox) * 4;
    out.set(resized.subarray(srcRow, srcRow + fitW * 4), dstRow);
  }
  return out;
}

function sampleBandBackground(
  rgba: Uint8Array,
  width: number,
  height: number,
  yStartRatio: number,
  yEndRatio: number
): Rgb | null {
  const y0 = Math.max(0, Math.floor(height * yStartRatio));
  const y1 = Math.min(height - 1, Math.floor(height * yEndRatio));
  const x0 = Math.floor(width * 0.14);
  const x1 = Math.ceil(width * 0.86);

  const candidates: Array<{ r: number; g: number; b: number; lum: number }> = [];
  const stepX = Math.max(1, Math.floor((x1 - x0) / 32));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 8));

  for (let y = y0; y <= y1; y += stepY) {
    for (let x = x0; x < x1; x += stepX) {
      const idx = (y * width + x) * 4;
      if (rgba[idx + 3] < 245) continue;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      candidates.push({ r, g, b, lum });
    }
  }

  if (candidates.length < 8) {
    return null;
  }
  // Pick the lower quartile of luminance so bright logo foreground strokes are excluded
  candidates.sort((a, b) => a.lum - b.lum);
  const sliceEnd = Math.max(1, Math.floor(candidates.length * 0.35));
  const median = candidates[Math.floor(sliceEnd / 2)];
  return [median.r, median.g, median.b];
}

function hasOpaqueCorners(rgba: Uint8Array, width: number, height: number): boolean {
  const corners = [
    0,
    (width - 1) * 4,
    (height - 1) * width * 4,
    ((height - 1) * width + (width - 1)) * 4
  ];
  return corners.every((idx) => rgba[idx + 3] >= 250);
}

function deriveBackgroundGradient(
  rgba: Uint8Array,
  width: number,
  height: number,
  fallbackHex: string
): { top: Rgb; mid: Rgb; bot: Rgb; opaqueCorners: boolean } {
  const opaqueCorners = hasOpaqueCorners(rgba, width, height);
  if (opaqueCorners) {
    const tl: Rgb = [rgba[0], rgba[1], rgba[2]];
    const blIdx = (height - 1) * width * 4;
    const bl: Rgb = [rgba[blIdx], rgba[blIdx + 1], rgba[blIdx + 2]];
    const mid: Rgb = [
      Math.round((tl[0] + bl[0]) / 2),
      Math.round((tl[1] + bl[1]) / 2),
      Math.round((tl[2] + bl[2]) / 2)
    ];
    return { top: tl, mid, bot: bl, opaqueCorners: true };
  }

  const top = sampleBandBackground(rgba, width, height, 0.14, 0.2);
  const bot = sampleBandBackground(rgba, width, height, 0.8, 0.86);
  if (top && bot) {
    const mid: Rgb = [
      Math.round((top[0] + bot[0]) * 0.35),
      Math.round((top[1] + bot[1]) * 0.35),
      Math.round((top[2] + bot[2]) * 0.35)
    ];
    return { top, mid, bot, opaqueCorners: false };
  }

  const fb = parseHexRgb(fallbackHex);
  return { top: fb, mid: fb, bot: fb, opaqueCorners: false };
}

function compositeCenteredOnGradient(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  canvasSize: number,
  fgRatio: number,
  gradient: { top: Rgb; mid: Rgb; bot: Rgb }
): Uint8Array {
  const out = new Uint8Array(canvasSize * canvasSize * 4);

  for (let y = 0; y < canvasSize; y += 1) {
    const t = canvasSize > 1 ? y / (canvasSize - 1) : 0;
    const c =
      t < 0.5
        ? ([
            Math.round(gradient.top[0] * (1 - t * 2) + gradient.mid[0] * (t * 2)),
            Math.round(gradient.top[1] * (1 - t * 2) + gradient.mid[1] * (t * 2)),
            Math.round(gradient.top[2] * (1 - t * 2) + gradient.mid[2] * (t * 2))
          ] as const)
        : ([
            Math.round(gradient.mid[0] * (1 - (t - 0.5) * 2) + gradient.bot[0] * ((t - 0.5) * 2)),
            Math.round(gradient.mid[1] * (1 - (t - 0.5) * 2) + gradient.bot[1] * ((t - 0.5) * 2)),
            Math.round(gradient.mid[2] * (1 - (t - 0.5) * 2) + gradient.bot[2] * ((t - 0.5) * 2))
          ] as const);

    for (let x = 0; x < canvasSize; x += 1) {
      const idx = (y * canvasSize + x) * 4;
      out[idx] = c[0];
      out[idx + 1] = c[1];
      out[idx + 2] = c[2];
      out[idx + 3] = 255;
    }
  }

  const fgSize = Math.max(1, Math.round(canvasSize * fgRatio));
  const resizedFg = resizeRgba(src, srcW, srcH, fgSize, fgSize);
  const offset = Math.floor((canvasSize - fgSize) / 2);

  for (let y = 0; y < fgSize; y += 1) {
    const dstY = y + offset;
    if (dstY < 0 || dstY >= canvasSize) continue;
    for (let x = 0; x < fgSize; x += 1) {
      const dstX = x + offset;
      if (dstX < 0 || dstX >= canvasSize) continue;
      const srcIdx = (y * fgSize + x) * 4;
      const alpha = resizedFg[srcIdx + 3] / 255;
      if (alpha <= 0) continue;
      const dstIdx = (dstY * canvasSize + dstX) * 4;
      const inv = 1 - alpha;
      out[dstIdx] = Math.round(resizedFg[srcIdx] * alpha + out[dstIdx] * inv);
      out[dstIdx + 1] = Math.round(resizedFg[srcIdx + 1] * alpha + out[dstIdx + 1] * inv);
      out[dstIdx + 2] = Math.round(resizedFg[srcIdx + 2] * alpha + out[dstIdx + 2] * inv);
      out[dstIdx + 3] = 255;
    }
  }

  return out;
}

function computeMaskableFgRatio(
  squareRgba: Uint8Array,
  size: number,
  gradient: { top: Rgb; mid: Rgb; bot: Rgb; opaqueCorners: boolean }
): number {
  const half = size / 2;
  const center = (size - 1) / 2;
  let maxNormR = 0;

  if (!gradient.opaqueCorners) {
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (squareRgba[(y * size + x) * 4 + 3] > 32) {
          const r = Math.hypot(x - center, y - center) / half;
          if (r > maxNormR) maxNormR = r;
        }
      }
    }
    return maxNormR > 0 ? Math.min(0.76, 0.78 / maxNormR) : 0.76;
  }

  for (let y = 0; y < size; y += 1) {
    const t = size > 1 ? y / (size - 1) : 0;
    const bgR = gradient.top[0] * (1 - t) + gradient.bot[0] * t;
    const bgG = gradient.top[1] * (1 - t) + gradient.bot[1] * t;
    const bgB = gradient.top[2] * (1 - t) + gradient.bot[2] * t;
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4;
      if (squareRgba[idx + 3] < 32) continue;
      const dr = squareRgba[idx] - bgR;
      const dg = squareRgba[idx + 1] - bgG;
      const db = squareRgba[idx + 2] - bgB;
      if (dr * dr + dg * dg + db * db > 225) {
        const r = Math.hypot(x - center, y - center) / half;
        if (r > maxNormR) maxNormR = r;
      }
    }
  }

  if (maxNormR <= 0) {
    return 0.78 / Math.SQRT2;
  }
  return Math.min(0.82, 0.78 / maxNormR);
}

/**
 * Generates an exact-dimension PWA icon set (192, 512, maskable 512, 180 apple-touch, 32x32 ico)
 * from any valid PNG buffer (such as the local Orca official icon or a custom user PNG).
 */
export function buildDerivedPwaIconsFromPng(
  sourceBuffer: Buffer,
  options: { backgroundColor: string }
): DerivedPwaIconSet {
  const decoded = decodePngRgba(sourceBuffer);
  const { width, height, rgba } = decoded;

  const square512 = fitContainRgba(rgba, width, height, 512);
  const icon512 =
    width === 512 && height === 512 ? sourceBuffer : encodePngRgba(512, 512, square512);

  const icon192 =
    width === 192 && height === 192
      ? sourceBuffer
      : encodePngRgba(192, 192, fitContainRgba(rgba, width, height, 192));

  const faviconIco = buildFaviconIcoFromDecoded(sourceBuffer, decoded);

  const gradient = deriveBackgroundGradient(square512, 512, 512, options.backgroundColor);

  // Scale foreground artwork so its furthest pixels remain inside the 80% safe-zone circle (r <= 204.8px).
  const maskableRatio = computeMaskableFgRatio(square512, 512, gradient);
  const maskableRgba = compositeCenteredOnGradient(square512, 512, 512, 512, maskableRatio, gradient);
  const iconMaskable512 = encodePngRgba(512, 512, maskableRgba);

  const touchRatio = gradient.opaqueCorners ? 1.0 : 0.86;
  const touchRgba = compositeCenteredOnGradient(square512, 512, 512, 180, touchRatio, gradient);
  const appleTouchIcon = encodePngRgba(180, 180, touchRgba);

  return {
    icon192,
    icon512,
    iconMaskable512,
    appleTouchIcon,
    faviconIco,
    sizes: {
      icon192: "192x192",
      icon512: "512x512",
      iconMaskable512: "512x512",
      appleTouchIcon: "180x180"
    }
  };
}
