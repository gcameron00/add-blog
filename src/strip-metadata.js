/**
 * Removes embedded metadata from an image before it is served (src/media.js).
 * A phone photo carries where and when it was taken, and on what device;
 * none of that should reach readers just because the photo was published.
 *
 * Works on the container only, so pixels are never re-encoded. Each format
 * keeps an allow-list of what affects rendering (colour profile, animation,
 * transparency) and drops the rest, rather than listing what to remove. The
 * one thing carried over from EXIF is orientation, without which a portrait
 * photo would display on its side.
 *
 * Anything after the end of the image goes too: phones append HDR gain maps
 * and motion-photo videos there, which can hold metadata of their own.
 *
 * Not covered: AVIF, whose metadata sits behind a nested box structure that
 * needs a real parser, and GIF, which has no EXIF.
 */

import { sniffContentType } from './media-parse.js';

/** `bytes` without its metadata. Returned as it came if it isn't a JPEG, PNG or WebP. */
export function stripImageMetadata(bytes) {
  // By content, not label: an upload's declared type isn't checked against its bytes.
  switch (sniffContentType(bytes)) {
    case 'image/jpeg': return stripJpeg(bytes);
    case 'image/png': return stripPng(bytes);
    case 'image/webp': return stripWebp(bytes);
    default: return bytes;
  }
}

const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const ascii = (bytes, start, end) => String.fromCharCode(...bytes.subarray(start, end));

function concat(parts) {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/* --- Orientation ---------------------------------------------------------- */

const EXIF_HEADER = 'Exif\0\0';
const ORIENTATION_TAG = 0x0112;

/** The EXIF orientation (2–8), or null if it is absent, unreadable, or 1 (upright, the default). */
function readOrientation(exif) {
  const tiff = ascii(exif, 0, 6) === EXIF_HEADER ? exif.subarray(6) : exif;
  const view = viewOf(tiff);
  try {
    const littleEndian = ascii(tiff, 0, 2) === 'II';
    const ifd = view.getUint32(4, littleEndian);
    const count = view.getUint16(ifd, littleEndian);
    for (let i = 0; i < count; i++) {
      const entry = ifd + 2 + i * 12;
      if (view.getUint16(entry, littleEndian) !== ORIENTATION_TAG) continue;
      const value = view.getUint16(entry + 8, littleEndian);
      return value >= 2 && value <= 8 ? value : null;
    }
  } catch {
    // Truncated or malformed EXIF: nothing usable to carry over.
  }
  return null;
}

/** A TIFF block holding the orientation tag and nothing else. */
function orientationTiff(orientation) {
  return new Uint8Array([
    0x4d, 0x4d, 0, 42, 0, 0, 0, 8, // big-endian header; first directory at 8
    0, 1, // one entry:
    0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, // orientation, SHORT, one value
    0, 0, 0, 0, // no further directory
  ]);
}

/* --- JPEG ----------------------------------------------------------------- */

function keepJpegSegment(marker, segment) {
  if (marker === 0xfe) return false; // comment
  if (marker < 0xe0 || marker > 0xef) return true; // not application data: part of the image
  if (marker === 0xe0 || marker === 0xee) return true; // JFIF; Adobe colour transform
  return marker === 0xe2 && ascii(segment, 4, 16) === 'ICC_PROFILE\0';
}

/** Where the compressed data starting at `offset` ends, i.e. the next real marker. */
function endOfScan(bytes, offset) {
  let i = offset;
  while ((i = bytes.indexOf(0xff, i)) !== -1 && i + 1 < bytes.length) {
    const next = bytes[i + 1];
    if (next === 0xff) i += 1; // fill byte
    else if (next === 0 || (next >= 0xd0 && next <= 0xd7)) i += 2; // escaped 0xff; restart marker
    else return i;
  }
  return bytes.length;
}

function stripJpeg(bytes) {
  const view = viewOf(bytes);
  const parts = [bytes.subarray(0, 2)];
  let orientation = null;
  let exifIndex = 1; // straight after the start marker, or after JFIF, which must come first
  let i = 2;

  while ((i = bytes.indexOf(0xff, i)) !== -1 && i + 1 < bytes.length) {
    const marker = bytes[i + 1];
    if (marker === 0xff) { i += 1; continue; } // fill byte
    if (marker === 0) { i += 2; continue; } // stray data between segments, which decoders skip
    if (marker === 0xd9) { parts.push(bytes.subarray(i, i + 2)); break; } // end of image
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; } // no payload

    if (i + 4 > bytes.length) break;
    const end = i + 2 + view.getUint16(i + 2);
    const segment = bytes.subarray(i, end);
    if (marker === 0xe1 && ascii(segment, 4, 10) === EXIF_HEADER) orientation ??= readOrientation(segment.subarray(4));
    if (keepJpegSegment(marker, segment)) {
      parts.push(segment);
      if (marker === 0xe0 && parts.length === 2) exifIndex = 2;
    }
    i = end;

    if (marker === 0xda) { // start of scan: compressed data follows
      const scanEnd = endOfScan(bytes, i);
      parts.push(bytes.subarray(i, scanEnd));
      i = scanEnd;
    }
  }

  if (orientation) {
    const payload = concat([Uint8Array.from(EXIF_HEADER, (c) => c.charCodeAt(0)), orientationTiff(orientation)]);
    parts.splice(exifIndex, 0, new Uint8Array([0xff, 0xe1, 0, payload.length + 2]), payload);
  }
  return concat(parts);
}

/* --- PNG ------------------------------------------------------------------ */

// Beyond the critical chunks (capital first letter): transparency, colour,
// pixel density and animation.
const PNG_KEEP = new Set([
  'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'cICP', 'mDCV', 'cLLI', 'bKGD', 'hIST', 'pHYs', 'sPLT', 'acTL', 'fcTL', 'fdAT',
]);

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

function pngChunk(type, data) {
  const chunk = new Uint8Array(data.length + 12);
  const view = viewOf(chunk);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
  return chunk;
}

function stripPng(bytes) {
  const view = viewOf(bytes);
  const parts = [bytes.subarray(0, 8)];
  for (let i = 8; i + 8 <= bytes.length; ) {
    const type = ascii(bytes, i + 4, i + 8);
    const end = i + 12 + view.getUint32(i);
    if (/^[A-Z]/.test(type) || PNG_KEEP.has(type)) {
      parts.push(bytes.subarray(i, end));
    } else if (type === 'eXIf') {
      const orientation = readOrientation(bytes.subarray(i + 8, end - 4));
      if (orientation) parts.push(pngChunk('eXIf', orientationTiff(orientation)));
    }
    if (type === 'IEND') break;
    i = end;
  }
  return concat(parts);
}

/* --- WebP ----------------------------------------------------------------- */

const WEBP_KEEP = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP']);
const WEBP_FLAG_XMP = 0x04;
const WEBP_FLAG_EXIF = 0x08;

function stripWebp(bytes) {
  const view = viewOf(bytes);
  const riffEnd = Math.min(8 + view.getUint32(4, true), bytes.length);
  const parts = [bytes.slice(0, 12)];
  let header = null; // our copy of VP8X, whose flags say which metadata chunks exist
  let orientation = null;

  for (let i = 12; i + 8 <= riffEnd; ) {
    const type = ascii(bytes, i, i + 4);
    const size = view.getUint32(i + 4, true);
    const end = i + 8 + size + (size % 2); // chunks are padded to an even length
    if (type === 'VP8X') parts.push((header = bytes.slice(i, end)));
    else if (WEBP_KEEP.has(type)) parts.push(bytes.subarray(i, end));
    else if (type === 'EXIF') orientation = readOrientation(bytes.subarray(i + 8, i + 8 + size));
    i = end;
  }

  if (header) header[8] &= ~(WEBP_FLAG_XMP | WEBP_FLAG_EXIF);
  if (header && orientation) {
    header[8] |= WEBP_FLAG_EXIF;
    const tiff = orientationTiff(orientation);
    parts.push(new Uint8Array([0x45, 0x58, 0x49, 0x46, tiff.length, 0, 0, 0]), tiff); // "EXIF", length
  }

  const out = concat(parts);
  viewOf(out).setUint32(4, out.length - 8, true);
  return out;
}
