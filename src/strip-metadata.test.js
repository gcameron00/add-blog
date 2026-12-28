import { describe, expect, it } from 'vitest';
import { stripImageMetadata } from './strip-metadata.js';

const latin1 = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const text = (bytes) => Array.from(bytes, (b) => String.fromCharCode(b)).join('');
const strip = (binary) => text(stripImageMetadata(latin1(binary)));
const u16 = (n) => String.fromCharCode((n >> 8) & 255, n & 255);
const u32 = (n) => u16(n >>> 16) + u16(n & 0xffff);
const u32le = (n) => [...u32(n)].reverse().join('');

const SECRET = 'GPS 46.8N 9.2E';
/** A big-endian TIFF block: orientation, plus something that must not survive. */
const tiff = (orientation) => `MM\0*${u32(8)}${u16(1)}${u16(0x0112)}${u16(3)}${u32(1)}${u16(orientation)}\0\0${u32(0)}${SECRET}`;
/** The same block with only the orientation in it. */
const minimalTiff = (orientation) => tiff(orientation).replace(SECRET, '');

describe('JPEG', () => {
  const segment = (marker, data) => `\xff${String.fromCharCode(marker)}${u16(data.length + 2)}${data}`;
  const SOI = '\xff\xd8';
  const EOI = '\xff\xd9';
  const jfif = segment(0xe0, 'JFIF\0\x01\x01\0\0\x01\0\x01\0\0');
  const icc = segment(0xe2, 'ICC_PROFILE\0\x01\x01profile');
  const adobe = segment(0xee, 'Adobe\0d\0\0\0\0\x01');
  const exif = (orientation) => segment(0xe1, `Exif\0\0${tiff(orientation)}`);
  // Two scans, with an escaped 0xff and a restart marker in the data.
  const image = `${segment(0xdb, 'quant')}${segment(0xda, 'scan1')}ab\xff\0cd\xff\xd0ef${segment(0xc4, 'huff')}${segment(0xda, 'scan2')}gh`;

  it('drops EXIF, XMP, IPTC, comments and the multi-picture index, and keeps what affects rendering', () => {
    const metadata = [
      exif(1),
      segment(0xe1, `http://ns.adobe.com/xap/1.0/\0${SECRET}`),
      segment(0xed, `Photoshop 3.0\0${SECRET}`),
      segment(0xe2, `MPF\0${SECRET}`),
      segment(0xfe, SECRET),
    ].join('');
    expect(strip(SOI + jfif + metadata + icc + adobe + image + EOI)).toBe(SOI + jfif + icc + adobe + image + EOI);
  });

  it('drops anything appended after the image, such as a gain map or motion video', () => {
    expect(strip(SOI + jfif + image + EOI + SOI + exif(1) + image + EOI + SECRET)).toBe(SOI + jfif + image + EOI);
  });

  it('keeps the orientation, and only that, from EXIF', () => {
    const kept = segment(0xe1, `Exif\0\0${minimalTiff(6)}`);
    expect(strip(SOI + exif(6) + image + EOI)).toBe(SOI + kept + image + EOI);
    expect(strip(SOI + jfif + exif(6) + image + EOI)).toBe(SOI + jfif + kept + image + EOI);
  });

  it('copes with a truncated file, malformed EXIF and stray bytes between segments', () => {
    expect(strip(SOI + exif(1) + image)).toBe(SOI + image);
    expect(strip(SOI + segment(0xe1, 'Exif\0\0MM') + image + EOI)).toBe(SOI + image + EOI);
    expect(strip(`${SOI}${jfif}\0\0${exif(1)}${image}${EOI}`)).toBe(SOI + jfif + image + EOI);
    expect(strip(`${SOI}\xff\xe1`)).toBe(SOI);
  });
});

describe('PNG', () => {
  const SIGNATURE = '\x89PNG\r\n\x1a\n';
  const chunk = (type, data) => `${u32(data.length)}${type}${data}CRC.`;
  const ihdr = chunk('IHDR', 'header');
  const rest = chunk('iCCP', 'profile') + chunk('IDAT', 'pixels') + chunk('IEND', '');

  it('drops text, time and EXIF chunks and trailing data, and keeps the colour profile', () => {
    const metadata = ['tEXt', 'zTXt', 'iTXt', 'tIME'].map((type) => chunk(type, SECRET)).join('') + chunk('eXIf', tiff(1));
    expect(strip(SIGNATURE + ihdr + metadata + rest + SECRET)).toBe(SIGNATURE + ihdr + rest);
  });

  it('keeps the orientation in a valid chunk of its own', () => {
    const out = strip(SIGNATURE + ihdr + chunk('eXIf', tiff(8)) + rest);
    expect(out).toContain(`${u32(26)}eXIf${minimalTiff(8)}`);
    expect(out).not.toContain(SECRET);
  });
});

describe('WebP', () => {
  const chunk = (type, data) => `${type}${u32le(data.length)}${data}${data.length % 2 ? '\0' : ''}`;
  const webp = (body) => `RIFF${u32le(body.length + 4)}WEBP${body}`;
  const vp8x = (flags) => chunk('VP8X', `${String.fromCharCode(flags)}\0\0\0\x07\0\0\x04\0\0`);
  const icc = chunk('ICCP', 'odd');
  const pixels = chunk('VP8 ', 'pixels');

  it('drops EXIF and XMP, and corrects the header flags and length', () => {
    const file = webp(vp8x(0x2c) + icc + pixels + chunk('EXIF', tiff(1)) + chunk('XMP ', SECRET)) + SECRET;
    expect(strip(file)).toBe(webp(vp8x(0x20) + icc + pixels));
  });

  it('keeps the orientation', () => {
    const file = webp(vp8x(0x08) + pixels + chunk('EXIF', tiff(3)));
    expect(strip(file)).toBe(webp(vp8x(0x08) + pixels + chunk('EXIF', minimalTiff(3))));
  });
});

it('returns any other file untouched', () => {
  for (const other of ['GIF89a...', 'fake-png-bytes', '']) {
    const bytes = latin1(other);
    expect(stripImageMetadata(bytes)).toBe(bytes);
  }
});
