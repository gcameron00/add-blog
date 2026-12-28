/**
 * GET /media/:key — streams an object straight from R2. Per
 * docs/architecture.md §4, the bucket itself is never made publicly
 * readable; this route is the only path to it.
 */

import { safeDecode } from './safe-decode.js';
import { stripImageMetadata } from './strip-metadata.js';
import { GPX_CONTENT_TYPE } from './track.js';

const CACHE_CONTROL = 'public, max-age=31536000, immutable';

export async function handleMedia(request, url, env) {
  if (!url.pathname.startsWith('/media/')) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  // No R2 binding yet — fall through to static assets rather than throwing.
  if (!env.MEDIA) return null;

  const key = safeDecode(url.pathname.slice('/media/'.length));
  if (key === null) return new Response('Not found', { status: 404 });
  if (!key) return null;

  const object = await env.MEDIA.get(key, { onlyIf: request.headers });
  if (!object) return new Response('Not found', { status: 404 });
  // A raw GPX track still has its untrimmed start and end (often someone's
  // home) — published posts only ever carry the trimmed copy src/track.js
  // derives from it at save time, so the original is never served publicly.
  if (object.httpMetadata?.contentType === GPX_CONTENT_TYPE) return new Response('Not found', { status: 404 });

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('Cache-Control', CACHE_CONTROL);

  // A conditional request (If-None-Match/If-Modified-Since) that matched
  // gets metadata back with no body — the correct response is 304, not 200.
  const hasBody = 'body' in object && object.body;
  if (!hasBody) return new Response(null, { status: 304, headers });
  if (request.method === 'HEAD') return new Response(null, { headers });
  // Every image leaves through here, however and whenever it was uploaded, so
  // this is where location and other embedded metadata comes off. R2 keeps
  // the original. src/edge-cache.js means it runs once per cached copy.
  if (object.httpMetadata?.contentType?.startsWith('image/')) {
    return new Response(stripImageMetadata(new Uint8Array(await object.arrayBuffer())), { headers });
  }
  return new Response(object.body, { headers });
}
