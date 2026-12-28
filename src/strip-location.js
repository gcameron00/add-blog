/**
 * Removes the GPS position from a photo before it is stored — phones embed
 * where a picture was taken, which is often someone's home.
 *
 * The position is overwritten with zeros where it sits, so nothing else in
 * the file moves or changes: pixels, orientation, colour profile, and HDR
 * gain maps, which phones append after the image and find by byte offset.
 * Other metadata (camera, capture time) is left alone on purpose; some of it
 * is what tells a phone how to show the HDR version.
 *
 * Covers EXIF and XMP in JPEG, PNG and WebP. AVIF isn't covered: its metadata
 * sits behind a nested box structure that needs a real parser.
 */

import { sniffContentType } from './media-parse.js';

/** A same-length copy of `bytes` with any GPS position blanked, or `bytes` itself if there is none. */
export function stripLocation(bytes) {
  // By content, not label: an upload's declared type isn't checked against its bytes.
  const blank = {
    'image/jpeg': blankJpeg, 'image/png': blankPng, 'image/webp': blankWebp,
  }[sniffContentType(bytes)];
  if (!blank) return bytes;
  const copy = bytes.slice();
  return blank(copy) ? copy : bytes;
}

// Everything below edits the bytes it is given, and returns whether it did.

const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const ascii = (bytes, start, end) => String.fromCharCode(...bytes.subarray(start, end));

/* --- EXIF and XMP --------------------------------------------------------- */

const EXIF_HEADER = 'Exif\0\0';
const GPS_TAG = 0x8825;
// Bytes per value for each TIFF field type, by type number.
const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];

function blankExif(exif) {
  const tiff = ascii(exif, 0, 6) === EXIF_HEADER ? exif.subarray(6) : exif;
  const view = viewOf(tiff);
  const littleEndian = ascii(tiff, 0, 2) === 'II';
  const u16 = (offset) => view.getUint16(offset, littleEndian);
  const u32 = (offset) => view.getUint32(offset, littleEndian);
  let changed = false;
  try {
    const main = u32(4);
    for (let i = 0; i < u16(main); i++) {
      const entry = main + 2 + i * 12;
      if (u16(entry) !== GPS_TAG) continue;
      const gps = u32(entry + 8);
      const count = u16(gps);
      for (let j = 0; j < count; j++) {
        const field = gps + 2 + j * 12;
        const size = (TYPE_SIZE[u16(field + 2)] || 0) * u32(field + 4);
        if (size > 4) tiff.fill(0, u32(field + 8), u32(field + 8) + size); // the value is stored elsewhere
        tiff.fill(0, field, field + 12);
        changed = true;
      }
      tiff.fill(0, gps, gps + 2); // now a list of no fields
    }
  } catch {
    // Truncated or malformed: whatever could be read has been blanked.
  }
  return changed;
}

// `exif:GPSLatitude="…"`, or the same as an element.
const XMP_GPS = /[\w-]+:GPS\w+\s*=\s*(?:"[^"]*"|'[^']*')|<([\w-]+:GPS\w+)\b[^>]*>[\s\S]*?<\/\1>/g;

function blankXmp(xmp) {
  let changed = false;
  for (const match of new TextDecoder('latin1').decode(xmp).matchAll(XMP_GPS)) {
    xmp.fill(0x20, match.index, match.index + match[0].length); // spaces, so it stays valid XML
    changed = true;
  }
  return changed;
}

/* --- Containers ----------------------------------------------------------- */

function blankJpeg(bytes) {
  const view = viewOf(bytes);
  let changed = false;
  let i = 0;
  while ((i = bytes.indexOf(0xff, i)) !== -1 && i + 4 <= bytes.length) {
    const marker = bytes[i + 1];
    if (marker === 0xff) { i += 1; continue; } // fill byte
    // Escaped 0xff, or a marker with no data. Going on past the end of the
    // image reaches any further ones appended to it (gain maps, previews).
    if (marker <= 0x01 || (marker >= 0xd0 && marker <= 0xd9)) { i += 2; continue; }
    const end = i + 2 + view.getUint16(i + 2);
    if (marker === 0xe1) {
      const data = bytes.subarray(i + 4, end);
      if (ascii(data, 0, 6) === EXIF_HEADER ? blankExif(data) : blankXmp(data)) changed = true;
    }
    i = end;
  }
  return changed;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

function blankPng(bytes) {
  const view = viewOf(bytes);
  let changed = false;
  for (let i = 8; i + 12 <= bytes.length; ) {
    const type = ascii(bytes, i + 4, i + 8);
    const end = i + 8 + view.getUint32(i);
    const data = bytes.subarray(i + 8, end);
    if ((type === 'eXIf' && blankExif(data)) || (type === 'iTXt' && blankXmp(data))) {
      if (end + 4 <= bytes.length) view.setUint32(end, crc32(bytes.subarray(i + 4, end)));
      changed = true;
    }
    i = end + 4;
  }
  return changed;
}

function blankWebp(bytes) {
  const view = viewOf(bytes);
  let changed = false;
  for (let i = 12; i + 8 <= bytes.length; ) {
    const type = ascii(bytes, i, i + 4);
    const size = view.getUint32(i + 4, true);
    const data = bytes.subarray(i + 8, i + 8 + size);
    if ((type === 'EXIF' && blankExif(data)) || (type === 'XMP ' && blankXmp(data))) changed = true;
    i += 8 + size + (size % 2); // chunks are padded to an even length
  }
  return changed;
}
