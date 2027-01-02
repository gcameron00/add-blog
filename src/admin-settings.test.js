import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { resolveAuthor } from './auth.js';
import { handleSettingsApi } from './admin-settings.js';
import { handleMcp } from './mcp.js';

const ADMIN_HOST = 'blog-admin.mysite.com';

function req(method, { body, headers = {}, noOrigin = false } = {}) {
  const url = new URL(`https://${ADMIN_HOST}/api/admin/settings`);
  const finalHeaders = { ...headers };
  if (body !== undefined) finalHeaders['Content-Type'] = 'application/json';
  if (!noOrigin) finalHeaders.Origin = url.origin;
  const request = new Request(url, { method, headers: finalHeaders, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { request, url };
}

async function call(identity, method, opts) {
  const { request, url } = req(method, opts);
  const ctx = createExecutionContext();
  const response = await handleSettingsApi(request, url, { env, ctx, identity });
  await waitOnExecutionContext(ctx);
  return response;
}

async function identityFor(email) {
  return { email, author: await resolveAuthor(env.DB, email) };
}

describe('GET /api/admin/settings', () => {
  it('returns every seeded key with the correct JSON type', async () => {
    const owner = await identityFor('grant@mysite.com');
    const res = await call(owner, 'GET');
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(typeof data.site_title).toBe('string');
    expect(typeof data.posts_per_page).toBe('number');
    expect(typeof data.allow_raw_html).toBe('boolean');
    expect(data.social_image_key).toBeNull();
    expect(data.admin_url).toContain('blog-admin');
    expect(data.site_icon_key).toBeNull();
  });
});

describe('PUT /api/admin/settings', () => {
  it('updates known keys for an owner and persists them', async () => {
    const owner = await identityFor('grant@mysite.com');
    const res = await call(owner, 'PUT', { body: { site_title: 'A New Title', posts_per_page: 5 } });
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.site_title).toBe('A New Title');
    expect(data.posts_per_page).toBe(5);

    const after = await (await call(owner, 'GET')).json();
    expect(after.data.site_title).toBe('A New Title');
  });

  it('leaves keys not present in the request untouched (partial update, not a wipe)', async () => {
    const owner = await identityFor('grant@mysite.com');
    await call(owner, 'PUT', { body: { site_title: 'Only This Changes' } });
    const { data } = await (await call(owner, 'GET')).json();
    expect(data.social_image_key).toBeNull(); // still present, not dropped
    expect(data.admin_url).toBeTruthy();
  });

  it('accepts site_icon_key (#15) and persists it', async () => {
    const owner = await identityFor('grant@mysite.com');
    const res = await call(owner, 'PUT', { body: { site_icon_key: '2026/08/abc123-icon.png' } });
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.site_icon_key).toBe('2026/08/abc123-icon.png');
  });

  it('rejects an unknown key with a field-tagged 400', async () => {
    const owner = await identityFor('grant@mysite.com');
    const res = await call(owner, 'PUT', { body: { not_a_real_setting: true } });
    expect(res.status).toBe(400);
    const { error } = await res.json();
    expect(error.field).toBe('not_a_real_setting');
  });

  it('403s a non-owner', async () => {
    const editor = await identityFor('ada@mysite.com');
    const res = await call(editor, 'PUT', { body: { site_title: 'Hijacked' } });
    expect(res.status).toBe(403);
  });

  it('rejects a missing Origin header', async () => {
    const owner = await identityFor('grant@mysite.com');
    const res = await call(owner, 'PUT', { body: { site_title: 'x' }, noOrigin: true });
    expect(res.status).toBe(403);
  });

  it('writes an audit_log entry', async () => {
    const owner = await identityFor('grant@mysite.com');
    await call(owner, 'PUT', { body: { timezone: 'America/New_York' } });
    const row = await env.DB
      .prepare(`SELECT * FROM audit_log WHERE action = 'settings.update' ORDER BY created_at DESC LIMIT 1`)
      .first();
    expect(row).toBeTruthy();
    expect(row.actor).toBe('grant@mysite.com');
    expect(JSON.parse(row.detail).keys).toContain('timezone');
  });

  describe('collections (migrations/0008_collections.sql)', () => {
    const PROJECT_COLLECTION = {
      type: 'project',
      label: 'Project',
      label_plural: 'Projects',
      base_path: '/portfolio',
      legacy_path: '/project',
      index_title: 'Portfolio',
      layout: 'grid',
      in_feed: false,
      in_sitemap: true,
      nav: { header: true, footer: false },
      fields: [{ key: 'status', label: 'Status', type: 'enum', options: ['Live', 'Archived'], display: 'badge' }],
    };

    it('is seeded to [] by migrations/0008_collections.sql', async () => {
      const owner = await identityFor('grant@mysite.com');
      const { data } = await (await call(owner, 'GET')).json();
      expect(data.collections).toEqual([]);
    });

    it('an owner can save a well-formed collections array', async () => {
      const owner = await identityFor('grant@mysite.com');
      const res = await call(owner, 'PUT', { body: { collections: [PROJECT_COLLECTION] } });
      expect(res.status).toBe(200);
      const { data } = await res.json();
      expect(data.collections).toEqual([PROJECT_COLLECTION]);
    });

    it('rejects a malformed collections array with a field-tagged 400 (validateCollections)', async () => {
      const owner = await identityFor('grant@mysite.com');
      const res = await call(owner, 'PUT', { body: { collections: [{ ...PROJECT_COLLECTION, base_path: '/admin' }] } });
      expect(res.status).toBe(400);
      const { error } = await res.json();
      expect(error.field).toBe('collections');
    });

    it('403s a non-owner — same settings.manage gate as every other key', async () => {
      const editor = await identityFor('ada@mysite.com');
      const res = await call(editor, 'PUT', { body: { collections: [PROJECT_COLLECTION] } });
      expect(res.status).toBe(403);
    });
  });
});

describe('site colours (#101)', () => {
  const put = async (body) => {
    const res = await call(await identityFor('grant@mysite.com'), 'PUT', { body });
    return { status: res.status, ...(await res.json()) };
  };

  it('stores all four, in lower case', async () => {
    const { status, data } = await put({ accent_light: '#2A2F8F', accent_dark: '#a5abff', header_light: '#2a2f8f', header_dark: '#1b1f5e' });
    expect(status).toBe(200);
    expect(data).toMatchObject({ accent_light: '#2a2f8f', accent_dark: '#a5abff', header_light: '#2a2f8f', header_dark: '#1b1f5e' });
  });

  it('clears one with null or an empty string, leaving the rest', async () => {
    await put({ accent_light: '#2a2f8f', header_light: '#2a2f8f', header_dark: '#1b1f5e' });
    const { data } = await put({ accent_light: null, header_light: '' });
    expect(data).toMatchObject({ accent_light: null, header_light: null, header_dark: '#1b1f5e' });
  });

  it('refuses anything but #rrggbb, naming the field, and saves nothing', async () => {
    await put({ header_light: '#2a2f8f', site_title: 'Before' });
    for (const bad of ['red', '#fff', '2a2f8f', '#2a2f8g', '#2a2f8f;}', ' #2a2f8f', 2764687, true, ['#2a2f8f'], {}]) {
      const { status, error } = await put({ site_title: 'After', header_light: bad });
      expect(status, JSON.stringify(bad)).toBe(400);
      expect(error.field).toBe('header_light');
    }
    const { data } = await put({});
    expect(data).toMatchObject({ header_light: '#2a2f8f', site_title: 'Before' });
  });

  it('refuses an accent that is hard to read on its page, giving the contrast', async () => {
    const yellow = await put({ accent_light: '#ffc933' });
    expect(yellow.status).toBe(400);
    expect(yellow.error.field).toBe('accent_light');
    expect(yellow.error.message).toContain('1.5 to 1');
    expect(yellow.error.message).toContain('darker');

    const indigo = await put({ accent_dark: '#2a2f8f' });
    expect(indigo.status).toBe(400);
    expect(indigo.error.message).toContain('1.7 to 1');
    expect(indigo.error.message).toContain('lighter');
  });

  it('accepts the same colours where they do read well, and any header', async () => {
    expect((await put({ accent_dark: '#ffc933', header_light: '#ffc933', header_dark: '#777777' })).status).toBe(200);
  });
});

describe('cache purge after a settings change (#74)', () => {
  const PUBLIC_HOST = 'purge.mysite.com';
  const purgeEnv = { ...env, PUBLIC_HOST };
  const COLLECTION = {
    type: 'route', label: 'Route', label_plural: 'Routes', base_path: '/routes', index_title: 'Routes', layout: 'grid',
    in_feed: false, in_sitemap: true, nav: { header: true, footer: false }, fields: [],
  };
  const BRANDED = [
    '/', '/archive/', '/tags/', '/about', '/about/', '/routes', '/routes/', '/site.webmanifest', '/feed.xml', '/atom.xml', '/sitemap.xml',
  ];

  const viaAdmin = (identity, input, ctx) => {
    const { request, url } = req('PUT', { body: input });
    return handleSettingsApi(request, url, { env: purgeEnv, ctx, identity });
  };
  const viaMcp = (identity, input, ctx) => {
    const url = new URL(`https://${ADMIN_HOST}/mcp`);
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'update_site_settings', arguments: input } });
    const request = new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    return handleMcp(request, url, { env: purgeEnv, ctx, identity });
  };

  /** Caches every branded URL, applies `input`, and returns the paths still cached. */
  async function stillCached(send, input) {
    const href = (path) => `https://${PUBLIC_HOST}${path}`;
    await Promise.all(BRANDED.map((path) =>
      caches.default.put(href(path), new Response('old', { headers: { 'Cache-Control': 'public, s-maxage=3600' } }))));
    const ctx = createExecutionContext();
    const res = await send(await identityFor('grant@mysite.com'), input, ctx);
    expect(res.status).toBe(200);
    expect((await res.json()).result?.isError).toBeFalsy();
    await waitOnExecutionContext(ctx);
    const left = await Promise.all(BRANDED.map(async (path) => ((await caches.default.match(href(path))) ? path : null)));
    return left.filter(Boolean);
  }

  describe.each([['the admin', viaAdmin], ['MCP', viaMcp]])('through %s', (_, send) => {
    it('clears every listed page, collection indexes included, for a branding key', async () => {
      await stillCached(send, { collections: [COLLECTION] });
      expect(await stillCached(send, { site_icon_key: '2026/12/abc-icon.png' })).toEqual([]);
    });

    it('clears them for a colour too (#101)', async () => {
      await stillCached(send, { collections: [COLLECTION] });
      expect(await stillCached(send, { header_dark: '#1b1f5e' })).toEqual([]);
    });

    it("clears a removed collection's old index page", async () => {
      await stillCached(send, { collections: [COLLECTION] });
      expect(await stillCached(send, { collections: [] })).toEqual([]);
    });

    it('clears nothing for any other key', async () => {
      expect(await stillCached(send, { style_guide: 'Short sentences.' })).toEqual(BRANDED);
    });
  });
});
