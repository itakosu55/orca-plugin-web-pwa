import zlib from "node:zlib";
import { assert, describe, test } from "orca/testing";
import {
  buildFaviconIcoFromPng,
  decodePngRgba,
  encodeIcoFromPng,
  encodePngRgba,
  PNG_SIGNATURE,
  readPngDimensions,
  wrapPngAsIco
} from "./png.ts";

function pngChunkCrc32(typeBytes: Uint8Array, data: Uint8Array): number {
  let c = 0xffffffff;
  for (const buf of [typeBytes, data]) {
    for (let i = 0; i < buf.length; i += 1) {
      c ^= buf[i];
      for (let k = 0; k < 8; k += 1) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeSolidRgb24Png(width: number, height: number, r: number, g: number, b: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 2; // colorType = RGB (24bpp)
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }
  const idat = zlib.deflateSync(raw);

  const makePngChunk = (type: string, data: Buffer): Buffer => {
    const typeBytes = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(pngChunkCrc32(typeBytes, data), 0);
    return Buffer.concat([lenBuf, typeBytes, data, crcBuf]);
  };

  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", Buffer.alloc(0))
  ]);
}

function makeSolidPng(width: number, height: number, r: number, g: number, b: number, a = 255): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = a;
  }
  return encodePngRgba(width, height, rgba);
}

function assertValidIcoContainer(ico: Buffer, expectedWidth: number, expectedHeight: number): Buffer {
  assert.ok(ico.length > 22, "ICO buffer must contain header + PNG payload");
  // ICONDIR (6 bytes)
  assert.equal(ico.readUInt16LE(0), 0, "ICONDIR reserved");
  assert.equal(ico.readUInt16LE(2), 1, "ICONDIR type=1 (ICO)");
  assert.equal(ico.readUInt16LE(4), 1, "ICONDIR count=1");

  // ICONDIRENTRY (16 bytes)
  assert.equal(ico[6], expectedWidth === 256 ? 0 : expectedWidth, "ICONDIRENTRY width");
  assert.equal(ico[7], expectedHeight === 256 ? 0 : expectedHeight, "ICONDIRENTRY height");
  assert.equal(ico[8], 0, "ICONDIRENTRY colorCount");
  assert.equal(ico[9], 0, "ICONDIRENTRY reserved");
  assert.equal(ico.readUInt16LE(10), 1, "ICONDIRENTRY planes=1");
  assert.equal(ico.readUInt16LE(12), 32, "ICONDIRENTRY bitCount=32");
  const bytesInRes = ico.readUInt32LE(14);
  const imageOffset = ico.readUInt32LE(18);
  assert.equal(imageOffset, 22, "ICONDIRENTRY imageOffset=22");
  assert.equal(bytesInRes, ico.length - 22, "ICONDIRENTRY bytesInRes matches PNG length");

  const embeddedPng = ico.subarray(22);
  assert.equal(embeddedPng.subarray(0, 8).equals(PNG_SIGNATURE), true, "Embedded PNG signature");
  assert.deepEqual(readPngDimensions(embeddedPng), {
    width: expectedWidth,
    height: expectedHeight
  });
  assert.equal(embeddedPng[24], 8, "Embedded PNG bitDepth=8");
  assert.equal(embeddedPng[25], 6, "Embedded PNG colorType=6 (RGBA8)");
  return embeddedPng;
}

describe("png.ts", () => {
  test("wrapPngAsIco wraps 32x32 PNG into standard 6+16 byte ICO container", () => {
    const png32 = makeSolidPng(32, 32, 34, 211, 238);
    const ico = wrapPngAsIco(png32);
    const embedded = assertValidIcoContainer(ico, 32, 32);
    assert.equal(embedded.equals(png32), true);
  });

  test("encodeIcoFromPng encodes 256x256 dimensions as 0 in ICONDIRENTRY", () => {
    const png256 = makeSolidPng(256, 256, 15, 23, 42);
    const ico = encodeIcoFromPng(png256, 256, 256);
    assertValidIcoContainer(ico, 256, 256);
  });

  test("wrapPngAsIco rejects invalid, truncated, bad-CRC, and oversized (>256px) PNGs", () => {
    assert.throws(() => wrapPngAsIco(Buffer.from("not-a-png")), /Invalid PNG/);
    const png32 = makeSolidPng(32, 32, 0, 0, 0);
    assert.throws(() => wrapPngAsIco(png32.subarray(0, 33)), /IEND|IDAT|Truncated/);
    const badCrc = Buffer.from(png32);
    badCrc[30] ^= 0xff; // Corrupt IHDR CRC
    assert.throws(() => wrapPngAsIco(badCrc), /CRC mismatch/);
    assert.throws(() => buildFaviconIcoFromPng(badCrc), /CRC mismatch/);
    const png512 = makeSolidPng(512, 512, 0, 0, 0);
    assert.throws(() => wrapPngAsIco(png512), /exceed ICO 256x256/);
  });

  test("wrapPngAsIco and buildFaviconIcoFromPng normalize non-RGBA8 (e.g. 24bpp RGB) PNGs to RGBA8", () => {
    const rgb32 = makeSolidRgb24Png(32, 32, 12, 148, 136);
    assert.equal(rgb32[25], 2);

    for (const ico of [wrapPngAsIco(rgb32), buildFaviconIcoFromPng(rgb32)]) {
      const embedded = assertValidIcoContainer(ico, 32, 32);
      const decoded = decodePngRgba(embedded);
      assert.equal(decoded.rgba[0], 12);
      assert.equal(decoded.rgba[1], 148);
      assert.equal(decoded.rgba[2], 136);
      assert.equal(decoded.rgba[3], 255);
    }
  });

  test("buildFaviconIcoFromPng resizes non-square and large PNGs to 32x32 PNG-in-ICO", () => {
    // 64x32 rectangular orange PNG -> centered 32x16 bar inside 32x32 transparent square
    const rectPng = makeSolidPng(64, 32, 249, 115, 22);
    const ico = buildFaviconIcoFromPng(rectPng);
    const embedded = assertValidIcoContainer(ico, 32, 32);
    const decoded = decodePngRgba(embedded);

    // Top row (y=0) is transparent margin; center row (y=16, x=16) is orange
    assert.equal(decoded.rgba[3], 0);
    const centerIdx = (16 * 32 + 16) * 4;
    assert.ok(decoded.rgba[centerIdx] > 230);
    assert.ok(decoded.rgba[centerIdx + 3] === 255);

    // Already-32x32 PNG is preserved verbatim inside ICO
    const exact32 = makeSolidPng(32, 32, 16, 185, 129);
    const exactIco = buildFaviconIcoFromPng(exact32);
    const embeddedExact = assertValidIcoContainer(exactIco, 32, 32);
    assert.equal(embeddedExact.equals(exact32), true);
  });
});
