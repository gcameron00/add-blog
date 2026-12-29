import { SELF, env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { decodePolyline } from '../assets/js/track-map.js';
import { handleCollectionItemPage } from './pages.js';
import {
  distanceMetres,
  encodePolyline,
  isMostlyInSwitzerland,
  looksLikeGpx,
  parseGpx,
  parseGpxName,
  renderPostBody,
  resolveTrackEmbeds,
  simplifyTrack,
  trimTrack,
  writeGpx,
} from './track.js';

// ~10 km due north from Laax in ~10 m steps.
const LAAX_LINE = Array.from({ length: 1001 }, (_, i) => [46.8 + i * 0.00009, 9.26]);

const trackLength = (points) => points.slice(1).reduce((sum, p, i) => sum + distanceMetres(points[i], p), 0);

function gpxOf(points, { kind = 'trkpt' } = {}) {
  const pts = points.map(([lat, lon]) => `<${kind} lat="${lat}" lon="${lon}"><ele>1000</ele></${kind}>`).join('');
  const body = kind === 'trkpt' ? `<trk><trkseg>${pts}</trkseg></trk>` : `<rte>${pts}</rte>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">${body}</gpx>`;
}

describe('parseGpx', () => {
  it('reads track points in order, with either attribute order and quote style', () => {
    const text = `<gpx><trk><trkseg><trkpt lon="9.1" lat='46.1'><ele>1</ele></trkpt><trkpt lat="46.2" lon="9.2"/></trkseg></trk></gpx>`;
    expect(parseGpx(text)).toEqual([[46.1, 9.1, 1], [46.2, 9.2]]);
  });

  it("reads each point's own elevation, never the next element's", () => {
    const text = '<gpx><trk><trkseg><trkpt lat="1" lon="1"><time>x</time><ele> -3.5 </ele></trkpt><trkpt lat="2" lon="2"></trkpt>' +
      '<trkpt lat="3" lon="3"/></trkseg></trk><wpt lat="9" lon="9"><ele>99</ele></wpt></gpx>';
    expect(parseGpx(text)).toEqual([[1, 1, -3.5], [2, 2], [3, 3]]);
  });

  it('prefers track points over route points, and falls back to route points', () => {
    const both = `<gpx><rte><rtept lat="1" lon="1"/></rte><trk><trkseg><trkpt lat="2" lon="2"/></trkseg></trk></gpx>`;
    expect(parseGpx(both)).toEqual([[2, 2]]);
    expect(parseGpx(gpxOf([[1, 2], [3, 4]], { kind: 'rtept' }))).toEqual([[1, 2, 1000], [3, 4, 1000]]);
  });

  it('accepts a namespace prefix and skips out-of-range or malformed points', () => {
    const text = `<gpx:gpx><gpx:trkpt lat="1.5" lon="-2"/><gpx:trkpt lat="91" lon="0"/><gpx:trkpt lat="x" lon="0"/></gpx:gpx>`;
    expect(parseGpx(text)).toEqual([[1.5, -2]]);
  });

  it('recognises GPX content by its root element', () => {
    const encode = (s) => new TextEncoder().encode(s);
    expect(looksLikeGpx(encode(gpxOf([[1, 2]])))).toBe(true);
    expect(looksLikeGpx(encode('<svg></svg>'))).toBe(false);
  });
});

describe('parseGpxName', () => {
  it("reads the track's name, not the file's, a waypoint's or an extension's", () => {
    const text = '<gpx><metadata><name>File</name></metadata><wpt lat="1" lon="1"><name>Home</name></wpt>' +
      '<trk><extensions><name>Device</name></extensions><name>Lai &amp; Crest&#xE0;</name><trkseg><trkpt lat="1" lon="1"/></trkseg></trk></gpx>';
    expect(parseGpxName(text)).toBe('Lai & Crestà');
    expect(parseGpxName(text.replace(/<name>Lai.*?<\/name>/, ''))).toBe('');
    expect(parseGpxName('<gpx><rte><name><![CDATA[A < B]]></name><rtept lat="1" lon="1"/></rte></gpx>')).toBe('A < B');
  });
});

describe('trimTrack', () => {
  it('interpolates elevation at the cuts, when both neighbours have one', () => {
    const climb = LAAX_LINE.map(([lat, lon], i) => [lat, lon, 1000 + i]);
    const step = distanceMetres(climb[0], climb[1]);
    const trimmed = trimTrack(climb, step * 10.5);
    expect(trimmed[0][2]).toBeCloseTo(1010.5, 3);
    expect(trimmed.at(-1)[2]).toBeCloseTo(1989.5, 3);
    expect(trimTrack([[46.8, 9.26, 1000], [46.9, 9.26]], 200)[0]).toHaveLength(2);
  });

  it('hides exactly the requested distance at each end', () => {
    const trimmed = trimTrack(LAAX_LINE, 200);
    expect(distanceMetres(LAAX_LINE[0], trimmed[0])).toBeCloseTo(200, 0);
    expect(distanceMetres(LAAX_LINE.at(-1), trimmed.at(-1))).toBeCloseTo(200, 0);
    expect(trackLength(trimmed)).toBeCloseTo(trackLength(LAAX_LINE) - 400, 0);
  });

  it('leaves the track alone for trim=0', () => {
    expect(trimTrack(LAAX_LINE, 0)).toEqual(LAAX_LINE);
  });

  it('returns nothing when the track is shorter than both trims together', () => {
    expect(trimTrack([[46, 9], [46.001, 9]], 200)).toEqual([]); // ~111 m
    expect(trimTrack([[46, 9]], 200)).toEqual([]);
  });

  it('keeps the middle of a single long segment', () => {
    expect(trimTrack([[46, 9], [46.01, 9]], 200)).toHaveLength(2); // ~1.1 km
  });
});

describe('simplifyTrack', () => {
  it('caps the point count and keeps both ends', () => {
    const wiggly = Array.from({ length: 20000 }, (_, i) => [46.8 + Math.sin(i / 300) * 0.05, 9.2 + i * 0.00002]);
    const simplified = simplifyTrack(wiggly);
    expect(simplified.length).toBeLessThanOrEqual(1500);
    expect(simplified[0]).toEqual(wiggly[0]);
    expect(simplified.at(-1)).toEqual(wiggly.at(-1));
  });

  it('drops redundant points along a straight line', () => {
    expect(simplifyTrack(LAAX_LINE)).toEqual([LAAX_LINE[0], LAAX_LINE.at(-1)]);
  });
});

describe('encodePolyline', () => {
  it("matches Google's reference example", () => {
    expect(encodePolyline([[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]])).toBe('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
  });

  it('round-trips through the browser decoder', () => {
    const points = [[46.81234, 9.26345], [46.8, 9.2], [-33.9, 151.2]];
    expect(decodePolyline(encodePolyline(points))).toEqual(points);
  });
});

describe('isMostlyInSwitzerland', () => {
  it.each([
    ['Laax', [46.81, 9.26]], ['Basel', [47.56, 7.59]], ['Zürich', [47.37, 8.54]],
    ['Geneva', [46.2, 6.14]], ['Lugano', [46.0, 8.95]], ['Zermatt', [46.02, 7.75]],
  ])('%s is inside', (_, point) => {
    expect(isMostlyInSwitzerland([point])).toBe(true);
  });

  it.each([
    ['Mulhouse', [47.75, 7.34]], ['Milan', [45.46, 9.19]], ['Chamonix', [45.92, 6.87]],
    ['Konstanz', [47.66, 9.17]], ['Vaduz', [47.14, 9.52]],
  ])('%s is outside', (_, point) => {
    expect(isMostlyInSwitzerland([point])).toBe(false);
  });

  it('tolerates a brief border crossing but not a mostly-foreign track', () => {
    const swiss = Array.from({ length: 95 }, () => [46.81, 9.26]);
    const french = Array.from({ length: 5 }, () => [47.75, 7.34]);
    expect(isMostlyInSwitzerland([...swiss, ...french])).toBe(true);
    expect(isMostlyInSwitzerland([...swiss.slice(0, 50), ...Array(50).fill([47.75, 7.34])])).toBe(false);
  });
});

describe('resolveTrackEmbeds / renderPostBody', () => {
  const KEY = '2026/09/aaaaaaaaaaaaaaaa-laax.gpx';

  async function putGpx(key, text) {
    await env.MEDIA.put(key, text, { httpMetadata: { contentType: 'application/gpx+xml' } });
  }

  it('swaps the placeholder for a trimmed, encoded track and drops the raw path', async () => {
    await putGpx(KEY, gpxOf(LAAX_LINE));
    const html = await renderPostBody(`Intro\n\n{{gpx: /media/${KEY}}}\n\nOutro`, env);

    expect(html).not.toContain('data-track-src');
    expect(html).not.toContain(KEY);
    expect(html).toContain('data-publisher="swisstopo"');
    expect(html).toContain('data-style="colour"');
    const encoded = html.match(/data-track="([^"]*)"/)[1].replace(/&amp;/g, '&');
    const points = decodePolyline(encoded);
    expect(distanceMetres(LAAX_LINE[0], points[0])).toBeCloseTo(200, -1);
    expect(html).toContain('<p>Intro</p>');
    expect(html).toContain('<p>Outro</p>');
  });

  it('honours publisher, style and trim, and falls back quietly for a style the publisher lacks', async () => {
    await putGpx(KEY, gpxOf(LAAX_LINE));
    const winter = await renderPostBody(`{{gpx: /media/${KEY} | style=winter | trim=0}}`, env);
    expect(winter).toContain('data-style="winter"');
    const points = decodePolyline(winter.match(/data-track="([^"]*)"/)[1].replace(/&amp;/g, '&'));
    expect(points[0]).toEqual(LAAX_LINE[0]);

    const otm = await renderPostBody(`{{gpx: /media/${KEY} | publisher=opentopomap | style=winter}}`, env);
    expect(otm).toContain('data-publisher="opentopomap"');
    expect(otm).toContain('data-style="standard"');
  });

  it('picks OpenTopoMap automatically for a track outside Switzerland', async () => {
    const key = '2026/09/bbbbbbbbbbbbbbbb-alsace.gpx';
    await putGpx(key, gpxOf(Array.from({ length: 200 }, (_, i) => [47.75 + i * 0.0001, 7.34])));
    expect(await renderPostBody(`{{gpx: /media/${key}}}`, env)).toContain('data-publisher="opentopomap"');
  });

  it('renders a visible error for a missing file or a track too short to trim', async () => {
    const missing = await renderPostBody('{{gpx: /media/2026/09/nope.gpx}}', env);
    expect(missing).toContain('track-map--error');
    expect(missing).toContain('no GPX file');

    const key = '2026/09/cccccccccccccccc-short.gpx';
    await putGpx(key, gpxOf([[46.8, 9.26], [46.801, 9.26]]));
    expect(await renderPostBody(`{{gpx: /media/${key}}}`, env)).toContain('too short');
  });

  it('leaves HTML with no placeholders untouched', async () => {
    const html = '<p>{{gpx: nothing to see}}</p>';
    expect(await resolveTrackEmbeds(html, env)).toBe(html);
  });
});

describe('writeGpx', () => {
  it('escapes the name and omits a missing elevation', () => {
    const gpx = writeGpx([[1, 2], [3, -0.0000001, 4.26]], 'A & <b>\u0001');
    expect(gpx).toContain('<name>A &amp; &lt;b&gt;</name>');
    expect(gpx).toContain('<trkpt lat="1.0000000" lon="2.0000000"/>');
    expect(gpx).toContain('<trkpt lat="3.0000000" lon="-0.0000001"><ele>4.3</ele></trkpt>');
  });
});

describe('download=yes', () => {
  const HOST = 'https://blog.mysite.com';
  const KEY = '2026/12/dddddddddddddddd-secret-upload-name.gpx';
  const FULL = '<?xml version="1.0"?><gpx version="1.1" creator="SecretWatch" xmlns:x="urn:x">' +
    '<metadata><author><name>Secret Author</name></author><time>2026-12-01T06:00:00Z</time></metadata>' +
    '<wpt lat="46.1234" lon="9.1234"><name>SecretWaypoint</name></wpt>' +
    '<trk><name>Caumasee loop</name><desc>SecretDesc</desc><trkseg>' +
    LAAX_LINE.map(([lat, lon], i) => `<trkpt lat="${lat}" lon="${lon}"><ele>${1000 + i}</ele><time>2026-12-01T07:00:00Z</time>` +
      '<extensions><x:hr>SecretHeartRate</x:hr></extensions></trkpt>').join('') +
    '</trkseg></trk></gpx>';
  const map = (options = '') => `{{gpx: /media/${KEY}${options}}}`;

  async function savePost(bodyMd, { status = 'published', type = 'post' } = {}) {
    const now = new Date().toISOString();
    const html = await renderPostBody(bodyMd, env);
    await env.DB
      .prepare(`
        INSERT OR REPLACE INTO posts (
          id, slug, title, excerpt, body_md, body_html, status, visibility, author_id,
          created_at, updated_at, published_at, post_type, type_fields
        ) VALUES ('gpx-dl', 'caumasee-loop', 'Post title', '', ?, ?, ?, 'public', 'a1', ?, ?, ?, ?, '{}')
      `)
      .bind(bodyMd, html, status, now, now, now, type)
      .run();
    return html;
  }
  const download = (n = 1) => SELF.fetch(`${HOST}/posts/caumasee-loop?gpx=${n}`);

  beforeEach(async () => {
    await env.MEDIA.put(KEY, FULL, { httpMetadata: { contentType: 'application/gpx+xml' } });
  });

  it('changes nothing for a map without it, and /media/ still refuses GPX', async () => {
    const html = await savePost(map());
    expect(html).not.toContain('gpx=');
    expect(await renderPostBody(map(' | download=no'), env)).toBe(html);
    expect((await download()).status).toBe(404);
    expect((await SELF.fetch(`${HOST}/media/${KEY}`)).status).toBe(404);
  });

  it.each([['trim=0', ' | trim=0'], ['the default trim', ''], ['a custom trim', ' | trim=750']])(
    'starts and ends where the map does for %s',
    async (_, options) => {
      const html = await savePost(map(`${options} | download=yes`));
      expect(html).toContain('<a href="?gpx=1"');
      expect(html).not.toContain(KEY);
      const drawn = decodePolyline(html.match(/data-track="([^"]*)"/)[1].replace(/&amp;/g, '&'));

      const res = await download();
      expect(res.status).toBe(200);
      const points = parseGpx(await res.text());
      expect(distanceMetres(points[0], drawn[0])).toBeLessThan(1);
      expect(distanceMetres(points.at(-1), drawn.at(-1))).toBeLessThan(1);
      expect(points.length).toBeGreaterThan(drawn.length); // not the map's simplified track
      expect(points[0]).toHaveLength(3);
    }
  );

  it('contains only the name, coordinates and elevation', async () => {
    await savePost(map(' | download=yes'));
    const res = await download();
    expect(res.headers.get('Content-Type')).toBe('application/gpx+xml');
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="caumasee-loop.gpx"');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const text = await res.text();
    expect(text).toContain('<name>Caumasee loop</name>');
    expect(text).not.toMatch(/secret|2026-12|46\.1234/i);
    const elements = new Set([...text.matchAll(/<([a-z]+)/g)].map(([, name]) => name));
    expect([...elements].sort()).toEqual(['ele', 'gpx', 'name', 'trk', 'trkpt', 'trkseg']);
  });

  it('serves only the maps that offer it, each with its own trim', async () => {
    const html = await savePost([map(' | trim=0'), map(' | trim=0 | download=yes'), map(' | trim=500 | download=yes')].join('\n\n'));
    expect([...html.matchAll(/\?gpx=(\d+)/g)].map(([, n]) => n)).toEqual(['2', '3']);
    expect((await download(1)).status).toBe(404);
    const second = await download(2);
    expect(second.headers.get('Content-Disposition')).toContain('caumasee-loop-2.gpx');
    expect(parseGpx(await second.text())[0].slice(0, 2)).toEqual(LAAX_LINE[0]);
    const third = parseGpx(await (await download(3)).text());
    expect(distanceMetres(LAAX_LINE[0], third[0])).toBeCloseTo(500, 0);
    for (const bad of ['4', '0', '', 'x', '-1']) expect((await download(bad)).status).toBe(404);
  });

  it('is not available for a draft, and stops when the post is unpublished or the option removed', async () => {
    await savePost(map(' | download=yes'), { status: 'draft' });
    expect((await download()).status).toBe(404);
    await savePost(map(' | download=yes'));
    expect((await download()).status).toBe(200);
    await env.DB.prepare(`UPDATE posts SET status = 'draft' WHERE id = 'gpx-dl'`).run();
    expect((await download()).status).toBe(404);
    await savePost(map());
    expect((await download()).status).toBe(404);
  });

  it('works on a collection item', async () => {
    const collections = [{ type: 'route', label: 'Route', base_path: '/routes', fields: [] }];
    await env.DB.prepare(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('collections', ?, '')`).bind(JSON.stringify(collections)).run();
    await savePost(map(' | download=yes'), { type: 'route' });
    const get = (query) => {
      const url = new URL(`${HOST}/routes/caumasee-loop${query}`);
      return handleCollectionItemPage(new Request(url), url, env);
    };
    expect((await get('?gpx=1')).headers.get('Content-Type')).toBe('application/gpx+xml');
    expect((await get('?gpx=2')).status).toBe(404);
    expect(await (await get('')).text()).toContain('href="?gpx=1"');
  });

  it('links to the post from the feeds, where a relative link would not resolve', async () => {
    await env.DB.prepare(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('feed_full_content', 'true', '')`).run();
    await savePost(map(' | download=yes'));
    for (const feed of ['feed.xml', 'atom.xml']) {
      const xml = await (await SELF.fetch(`${HOST}/${feed}`)).text();
      expect(xml).toContain(`${HOST}/posts/caumasee-loop?gpx=1`);
    }
  });
});
