/**
 * Whether a photo's metadata says where it was taken. Phones embed the GPS
 * position by default, and files are served as uploaded, so anyone who
 * downloads the photo can read it. The admin warns about it; the file itself
 * is never changed.
 *
 * Reads EXIF and XMP in JPEG, PNG and WebP. AVIF isn't covered: its metadata
 * sits behind a nested box structure that needs a real parser.
 */

import { sniffContentType } from './media-parse.js';

export function hasLocation(bytes) {
  try {
    // By content, not label: an upload's declared type isn't checked against its bytes.
    switch (sniffContentType(bytes)) {
      case 'image/jpeg': return jpegHasLocation(bytes);
      case 'image/png': return pngHasLocation(bytes);
      case 'image/webp': return webpHasLocation(bytes);
      default: return false;
    }
  } catch {
    return false; // truncated or malformed: no position that could be read
  }
}

const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const ascii = (bytes, start, end) => String.fromCharCode(...bytes.subarray(start, end));

const EXIF_HEADER = 'Exif\0\0';
const GPS_TAG = 0x8825;
const LATITUDE_TAG = 2;

function exifHasLocation(exif) {
  const tiff = ascii(exif, 0, 6) === EXIF_HEADER ? exif.subarray(6) : exif;
  const view = viewOf(tiff);
  const littleEndian = ascii(tiff, 0, 2) === 'II';
  /** The offset of `tag`'s entry in the directory at `directory`, or null. */
  const findEntry = (directory, tag) => {
    const count = view.getUint16(directory, littleEndian);
    for (let i = 0; i < count; i++) {
      const entry = directory + 2 + i * 12;
      if (view.getUint16(entry, littleEndian) === tag) return entry;
    }
    return null;
  };
  const gps = findEntry(view.getUint32(4, littleEndian), GPS_TAG);
  // Phones can write GPS details with no position in them, so look for one.
  return gps !== null && findEntry(view.getUint32(gps + 8, littleEndian), LATITUDE_TAG) !== null;
}

const xmpHasLocation = (xmp) => /:GPSLatitude\b/.test(new TextDecoder().decode(xmp));

function jpegHasLocation(bytes) {
  const view = viewOf(bytes);
  let i = 2;
  // Metadata comes before the image data, which starts at marker 0xda.
  while (i + 4 <= bytes.length && bytes[i] === 0xff && bytes[i + 1] !== 0xda) {
    const end = i + 2 + view.getUint16(i + 2);
    if (bytes[i + 1] === 0xe1) {
      const data = bytes.subarray(i + 4, end);
      if (ascii(data, 0, 6) === EXIF_HEADER ? exifHasLocation(data) : xmpHasLocation(data)) return true;
    }
    i = end;
  }
  return false;
}

function pngHasLocation(bytes) {
  const view = viewOf(bytes);
  for (let i = 8; i + 12 <= bytes.length; ) {
    const type = ascii(bytes, i + 4, i + 8);
    const end = i + 8 + view.getUint32(i);
    const data = bytes.subarray(i + 8, end);
    if ((type === 'eXIf' && exifHasLocation(data)) || (type === 'iTXt' && xmpHasLocation(data))) return true;
    i = end + 4;
  }
  return false;
}

function webpHasLocation(bytes) {
  const view = viewOf(bytes);
  for (let i = 12; i + 8 <= bytes.length; ) {
    const type = ascii(bytes, i, i + 4);
    const size = view.getUint32(i + 4, true);
    const data = bytes.subarray(i + 8, i + 8 + size);
    if ((type === 'EXIF' && exifHasLocation(data)) || (type === 'XMP ' && xmpHasLocation(data))) return true;
    i += 8 + size + (size % 2); // chunks are padded to an even length
  }
  return false;
}
