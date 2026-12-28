import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

const HOST = 'blog.mysite.com';
const KEY = '2026/07/test-image.png';
const URL_PATH = `/media/${KEY}`;

beforeAll(async () => {
  await env.MEDIA.put(KEY, new Blob(['fake-png-bytes']), {
    httpMetadata: { contentType: 'image/png' },
  });
});

describe('GET /media/:key', () => {
  it('never serves a raw GPX track, which still has its untrimmed ends', async () => {
    const key = '2026/09/0123456789abcdef-home.gpx';
    await env.MEDIA.put(key, '<gpx><trk><trkseg><trkpt lat="47.5" lon="7.6"/></trkseg></trk></gpx>', {
      httpMetadata: { contentType: 'application/gpx+xml' },
    });
    const res = await SELF.fetch(`https://${HOST}/media/${key}`);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain('trkpt');
  });

  it('streams the object with immutable caching', async () => {
    const res = await SELF.fetch(`https://${HOST}${URL_PATH}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(new TextDecoder().decode(await res.arrayBuffer())).toBe('fake-png-bytes');
  });

  it('serves a photo without its embedded metadata, whatever type it was labelled, and leaves the original in R2', async () => {
    const jpeg = '\xff\xd8\xff\xe1\0\x11Exif\0\0MM-secret\xff\xda\0\x02pixels\xff\xd9';
    const original = Uint8Array.from(jpeg, (c) => c.charCodeAt(0));
    for (const [key, contentType] of [['2026/12/a-photo.jpeg', 'image/jpeg'], ['2026/12/b-mislabelled.png', 'image/png']]) {
      await env.MEDIA.put(key, original, { httpMetadata: { contentType } });
      const served = new Uint8Array(await (await SELF.fetch(`https://${HOST}/media/${key}`)).arrayBuffer());
      expect(String.fromCharCode(...served)).toBe('\xff\xd8\xff\xda\0\x02pixels\xff\xd9');
      expect((await env.MEDIA.head(key)).size).toBe(original.length);
    }
  });

  it('404s for a key that was never uploaded', async () => {
    const res = await SELF.fetch(`https://${HOST}/media/2026/07/never-uploaded.png`);
    expect(res.status).toBe(404);
  });

  it('404s rather than 500s for percent-encoding that is not valid UTF-8', async () => {
    // Real paths a scanner sent to laax.ski on 2026-12-24.
    for (const key of ['2026/08/%8Ai%BA%F9O/phpinfo/', '2026/08/%F1%B7%C38.', '2026/08/.%F8']) {
      const res = await SELF.fetch(`https://${HOST}/media/${key}`);
      expect(res.status).toBe(404);
    }
  });

  it('still decodes a validly encoded key', async () => {
    await env.MEDIA.put('2026/07/zürich lake.png', 'x', { httpMetadata: { contentType: 'image/png' } });
    const res = await SELF.fetch(`https://${HOST}/media/2026/07/z%C3%BCrich%20lake.png`);
    expect(res.status).toBe(200);
    await res.arrayBuffer();
  });

  it('supports HEAD with no body', async () => {
    const res = await SELF.fetch(`https://${HOST}${URL_PATH}`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });

  it('honours If-None-Match with a 304', async () => {
    const first = await SELF.fetch(`https://${HOST}${URL_PATH}`);
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();

    const second = await SELF.fetch(`https://${HOST}${URL_PATH}`, { headers: { 'If-None-Match': etag } });
    expect(second.status).toBe(304);
  });
});
