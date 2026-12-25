/**
 * decodeURIComponent for text taken from a request path. Returns null when
 * the percent-encoding isn't valid UTF-8 (e.g. `%8A`), where the built-in
 * throws a URIError. Vulnerability scanners send such paths routinely, and
 * uncaught that is a 500 for what should be a 404. Null is distinct from ''
 * so a caller can still tell "malformed" from "empty".
 */
export function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}
