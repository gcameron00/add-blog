import { describe, expect, it } from 'vitest';
import { stripLocation } from './strip-location.js';

const latin1 = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const text = (bytes) => Array.from(bytes, (b) => String.fromCharCode(b)).join('');
const strip = (binary) => text(stripLocation(latin1(binary)));
const reverse = (s) => [...s].reverse().join('');
const be16 = (n) => String.fromCharCode((n >> 8) & 255, n & 255);
const be32 = (n) => be16(n >>> 16) + be16(n & 0xffff);

const POSITION = 'N46.8 E9.2 A1100'; // 16 bytes: two rationals
/** A TIFF block with an orientation and a GPS position, or with that position blanked. */
function tiff({ blanked = false, littleEndian = false } = {}) {
  const u16 = (n) => (littleEndian ? reverse(be16(n)) : be16(n));
  const u32 = (n) => (littleEndian ? reverse(be32(n)) : be32(n));
  const gps = blanked
    ? '\0'.repeat(2 + 24)
    : u16(2) + u16(1) + u16(2) + u32(2) + 'N\0\0\0' + u16(2) + u16(5) + u32(2) + u32(68);
  return (littleEndian ? 'II*\0' : 'MM\0*') + u32(8)
    + u16(2) + u16(0x0112) + u16(3) + u32(1) + u16(6) + '\0\0' + u16(0x8825) + u16(4) + u32(1) + u32(38) + u32(0)
    + gps + u32(0) + (blanked ? '\0'.repeat(16) : POSITION) + 'after';
}
const xmp = (gps) => `<rdf:Description hdr:Gain="1"${gps} tiff:Make="Apple"/>`;
const XMP_GPS = ' exif:GPSLatitude="46,8N"';

describe('JPEG', () => {
  const segment = (marker, data) => `\xff${String.fromCharCode(marker)}${be16(data.length + 2)}${data}`;
  const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0';
  const jpeg = (exif, xmpGps) =>
    `\xff\xd8${segment(0xe1, `Exif\0\0${exif}`)}${segment(0xe1, XMP_HEADER + xmp(xmpGps))}${segment(0xe2, 'MPF\0offsets')}`
    + `${segment(0xda, 'scan')}ab\xff\0cd\xff\xd0ef\xff\xd9`;

  it('blanks the position in EXIF and XMP, and changes nothing else', () => {
    for (const littleEndian of [false, true]) {
      expect(strip(jpeg(tiff({ littleEndian }), XMP_GPS))).toBe(jpeg(tiff({ littleEndian, blanked: true }), ' '.repeat(XMP_GPS.length)));
    }
  });

  it('covers further images appended to the first, such as an HDR gain map, and keeps them', () => {
    const clean = jpeg(tiff({ blanked: true }), '');
    expect(strip(clean + jpeg(tiff(), ''))).toBe(clean + clean);
  });

  it('copes with truncated files and malformed EXIF', () => {
    for (const broken of ['\xff\xd8\xff\xe1', `\xff\xd8${segment(0xe1, 'Exif\0\0MM')}`, `\xff\xd8${segment(0xe1, `Exif\0\0${tiff().slice(0, 45)}`)}`]) {
      expect(strip(broken)).toHaveLength(broken.length);
    }
  });
});

it('blanks a PNG and updates the checksum of the chunk it changed', () => {
  const chunk = (type, data, crc = 'CRC.') => `${be32(data.length)}${type}${data}${crc}`;
  const png = (exif) => `\x89PNG\r\n\x1a\n${chunk('IHDR', 'header')}${exif}${chunk('IDAT', 'pixels')}${chunk('IEND', '')}`;
  const out = strip(png(chunk('eXIf', tiff())));
  const crc = out.substr(out.indexOf('after') + 5, 4);
  expect(crc).not.toBe('CRC.');
  expect(out).toBe(png(chunk('eXIf', tiff({ blanked: true }), crc)));
});

it('blanks a WebP', () => {
  const chunk = (type, data) => `${type}${reverse(be32(data.length))}${data}${data.length % 2 ? '\0' : ''}`;
  const webp = (exif, xmpGps) => {
    const body = chunk('VP8X', 'flags') + chunk('VP8 ', 'pixels') + chunk('EXIF', exif) + chunk('XMP ', xmp(xmpGps));
    return `RIFF${reverse(be32(body.length + 4))}WEBP${body}`;
  };
  expect(strip(webp(tiff(), XMP_GPS))).toBe(webp(tiff({ blanked: true }), ' '.repeat(XMP_GPS.length)));
});

it('removes a position written as an XMP element', () => {
  const out = strip(`\x89PNG\r\n\x1a\n${be32(50)}iTXt<a:b/><exif:GPSLatitude>46,8N</exif:GPSLatitude><c/>CRC.`.replace(be32(50), be32(54)));
  expect(out).not.toContain('46,8N');
  expect(out).toContain('<a:b/> ');
});

it('returns the same bytes, uncopied, when there is no position', () => {
  for (const other of [`\xff\xd8\xff\xe1${be16(8 + tiff().length)}Exif\0\0${tiff({ blanked: true })}`, 'GIF89a...', '%PDF-1.7', '']) {
    const bytes = latin1(other);
    expect(stripLocation(bytes)).toBe(bytes);
  }
});
