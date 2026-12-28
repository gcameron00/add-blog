import { describe, expect, it } from 'vitest';
import { hasLocation } from './photo-location.js';

const check = (binary) => hasLocation(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
const reverse = (s) => [...s].reverse().join('');
const be16 = (n) => String.fromCharCode((n >> 8) & 255, n & 255);
const be32 = (n) => be16(n >>> 16) + be16(n & 0xffff);

/** A TIFF block whose GPS directory holds one entry, `gpsTag` (2 is latitude). */
function tiff(gpsTag, littleEndian = false) {
  const u16 = (n) => (littleEndian ? reverse(be16(n)) : be16(n));
  const u32 = (n) => (littleEndian ? reverse(be32(n)) : be32(n));
  const entry = (tag, value) => u16(tag) + u16(4) + u32(1) + u32(value);
  return `${littleEndian ? 'II*\0' : 'MM\0*'}${u32(8)}${u16(2)}${entry(0x0112, 1)}${entry(0x8825, 38)}${u32(0)}${u16(1)}${entry(gpsTag, 0)}${u32(0)}`;
}
const LATITUDE = 2;
const TIMESTAMP = 7;
const XMP = '<rdf:Description exif:GPSLatitude="46,8N"/>';

const segment = (marker, data) => `\xff${String.fromCharCode(marker)}${be16(data.length + 2)}${data}`;
const pngChunk = (type, data) => `${be32(data.length)}${type}${data}CRC.`;
const webpChunk = (type, data) => `${type}${reverse(be32(data.length))}${data}${data.length % 2 ? '\0' : ''}`;
const containers = {
  JPEG: (exif, xmp) => `\xff\xd8${segment(0xe0, 'JFIF\0')}${segment(0xe1, `Exif\0\0${exif}`)}${segment(0xe1, `http://ns.adobe.com/xap/1.0/\0${xmp}`)}${segment(0xda, '')}pixels\xff\xd9`,
  PNG: (exif, xmp) => `\x89PNG\r\n\x1a\n${pngChunk('IHDR', 'odd')}${pngChunk('eXIf', exif)}${pngChunk('iTXt', xmp)}${pngChunk('IEND', '')}`,
  WebP: (exif, xmp) => `RIFFsizeWEBP${webpChunk('VP8X', 'odd')}${webpChunk('EXIF', exif)}${webpChunk('XMP ', xmp)}`,
};

describe.each(Object.entries(containers))('%s', (_name, file) => {
  it('finds a position in EXIF, in either byte order, or in XMP', () => {
    expect(check(file(tiff(LATITUDE), ''))).toBe(true);
    expect(check(file(tiff(LATITUDE, true), ''))).toBe(true);
    expect(check(file(tiff(TIMESTAMP), XMP))).toBe(true);
  });

  it('is not triggered by GPS details with no position', () => {
    expect(check(file(tiff(TIMESTAMP), '<rdf:Description tiff:Make="Apple"/>'))).toBe(false);
  });
});

it('answers false, rather than throwing, for malformed or other files', () => {
  const truncated = `\xff\xd8${segment(0xe1, `Exif\0\0${tiff(LATITUDE).slice(0, 39)}`)}`;
  for (const other of [truncated, '\xff\xd8\xff\xe1', `\xff\xd8${segment(0xe1, 'Exif\0\0MM')}`, 'GIF89a...', '%PDF-1.7', '']) {
    expect(check(other)).toBe(false);
  }
});
