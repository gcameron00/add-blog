/**
 * Phase 6 — MCP server (src/mcp.js). Calls `handleMcp` directly with a
 * manufactured `identity`, same pattern as src/admin-posts.test.js: the
 * Access-JWT-to-identity step is src/access.js's job and is already covered
 * by src/admin-guard.test.js (including the "/mcp 401s with no JWT" case
 * ahead of this file existing at all).
 */
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { handleMcp } from './mcp.js';
import { resolveAuthor } from './auth.js';
import { recordView } from './views.js';
import { embedShortcodeReference } from '../assets/js/markdown.js';

const ADMIN_HOST = 'blog-admin.mysite.com';
let rpcId = 0;

function rpcRequest(method, params, { id = ++rpcId, sessionId } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const body = { jsonrpc: '2.0', method, params };
  if (id !== null) body.id = id;
  return new Request(`https://${ADMIN_HOST}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
}

async function call(identity, request) {
  const url = new URL(request.url);
  const ctx = createExecutionContext();
  const response = await handleMcp(request, url, { env, ctx, identity });
  await waitOnExecutionContext(ctx);
  return response;
}

async function rpc(identity, method, params, opts) {
  const res = await call(identity, rpcRequest(method, params, opts));
  return { res, body: await res.json() };
}

async function initialize(identity) {
  const { res, body } = await rpc(identity, 'initialize', { protocolVersion: '2025-06-18' });
  return { sessionId: res.headers.get('Mcp-Session-Id'), body };
}

let owner;
let editor;
let author;

beforeAll(async () => {
  owner = { email: 'grant@mysite.com', author: await resolveAuthor(env.DB, 'grant@mysite.com') };
  editor = { email: 'ada@mysite.com', author: await resolveAuthor(env.DB, 'ada@mysite.com') };
  await env.DB
    .prepare(`INSERT OR IGNORE INTO authors (id, email, name, role, created_at) VALUES (?, ?, ?, ?, ?)`)
    .bind('mcp-a1', 'mcp-author-role@mysite.com', 'MCP Author Role', 'author', '2026-07-01T00:00:00Z')
    .run();
  author = { email: 'mcp-author-role@mysite.com', author: await resolveAuthor(env.DB, 'mcp-author-role@mysite.com') };
});

describe('initialize', () => {
  it('mints a session id and names the actual site in serverInfo, not a static "add-blog"', async () => {
    const { sessionId, body } = await initialize(owner);
    expect(sessionId).toBeTruthy();
    expect(body.result.serverInfo.name).toContain('add-blog');
    expect(body.result.serverInfo.name).not.toBe('add-blog');
  });

  it('instructions advertise Apple Music single-track links and automatic theming', async () => {
    const { body } = await initialize(owner);
    expect(body.result.instructions).toContain(embedShortcodeReference());
    expect(body.result.instructions).toContain('?i=<trackId>');
    expect(body.result.instructions).toContain('do not add theme=');
  });
});

describe('tools/list — filtered by role', () => {
  it('owner sees every tool, including update_site_settings', async () => {
    const { body } = await rpc(owner, 'tools/list');
    const names = body.result.tools.map((t) => t.name);
    expect(names).toContain('update_site_settings');
    expect(names).toContain('publish_post');
    expect(names).toContain('list_posts');
  });

  it('author does not see publish_post, delete_post or update_site_settings', async () => {
    const { body } = await rpc(author, 'tools/list');
    const names = body.result.tools.map((t) => t.name);
    expect(names).toContain('create_post');
    expect(names).not.toContain('publish_post');
    expect(names).not.toContain('delete_post');
    expect(names).not.toContain('update_site_settings');
  });

  it('every tool description names the actual site, so two connected blogs are distinguishable', async () => {
    const { body } = await rpc(owner, 'tools/list');
    for (const tool of body.result.tools) {
      expect(tool.description).toContain('The add-blog Journal'); // seed.sql's site_title
    }
  });

  it("create_post/update_post body_md descriptions carry the shortcode reference, notes included", async () => {
    const { body } = await rpc(owner, 'tools/list');
    for (const name of ['create_post', 'update_post']) {
      const desc = body.result.tools.find((t) => t.name === name).inputSchema.properties.body_md.description;
      expect(desc).toContain(embedShortcodeReference());
      expect(desc).toContain('?i=<trackId>');
      expect(desc).toContain('do not add theme=');
    }
  });
});

describe('tools/call — read tools', () => {
  it('list_posts returns metadata without bodies', async () => {
    const { body } = await rpc(owner, 'tools/call', { name: 'list_posts', arguments: { status: 'published', limit: 5 } });
    expect(body.result.isError).toBeFalsy();
    expect(body.result.structuredContent.data.length).toBeGreaterThan(0);
    expect(body.result.structuredContent.data[0]).not.toHaveProperty('body_md');
  });

  it('get_post resolves by slug and omits body_html unless asked for', async () => {
    const { body } = await rpc(owner, 'tools/call', { name: 'get_post', arguments: { slug: 'shipping-a-blog-on-cloudflare-workers' } });
    expect(body.result.structuredContent.title).toContain('Shipping a blog');
    expect(body.result.structuredContent.body_html).toBeUndefined();
  });

  it('search_posts requires a query', async () => {
    const { body } = await rpc(owner, 'tools/call', { name: 'search_posts', arguments: {} });
    expect(body.result.isError).toBe(true);
    expect(JSON.parse(body.result.content[0].text).error.code).toBe('bad_request');
  });

  it('list_tags returns an object, not a bare array — structuredContent must be a JSON object per the MCP spec', async () => {
    const { body } = await rpc(owner, 'tools/call', { name: 'list_tags', arguments: {} });
    expect(body.result.isError).toBeFalsy();
    expect(Array.isArray(body.result.structuredContent)).toBe(false);
    expect(Array.isArray(body.result.structuredContent.data)).toBe(true);
  });
});

describe('tools/call — permission enforced at call time, not just at listing time', () => {
  it('an author calling publish_post directly gets a forbidden tool error, not a crash', async () => {
    const { body } = await rpc(author, 'tools/call', { name: 'publish_post', arguments: { slug: 'shipping-a-blog-on-cloudflare-workers' } });
    expect(body.result.isError).toBe(true);
    expect(JSON.parse(body.result.content[0].text).error.code).toBe('forbidden');
  });

  it('an unknown tool name is rejected the same way', async () => {
    const { body } = await rpc(owner, 'tools/call', { name: 'delete_everything', arguments: {} });
    expect(body.result.isError).toBe(true);
  });
});

describe('tools/call — writing', () => {
  it('create_post forces status to draft regardless of what is passed, and logs the call', async () => {
    const { body } = await rpc(author, 'tools/call', {
      name: 'create_post',
      arguments: { title: 'MCP-created post', body_md: 'Hello from a tool call.', status: 'published' },
    });
    expect(body.result.structuredContent.status).toBe('draft');

    const audit = await env.DB
      .prepare(`SELECT * FROM audit_log WHERE via = 'mcp' AND action = 'mcp.create_post' AND entity_id = ?`)
      .bind(body.result.structuredContent.id)
      .first();
    expect(audit).toBeTruthy();
    expect(audit.actor).toBe('mcp-author-role@mysite.com');
  });

  it('update_post keeps a hand-written excerpt when only body_md is sent (#82)', async () => {
    const update = async (args) => (await rpc(owner, 'tools/call', { name: 'update_post', arguments: args })).body.result.structuredContent;
    const { body } = await rpc(owner, 'tools/call', {
      name: 'create_post', arguments: { title: 'Excerpt kept', body_md: 'v1', excerpt: 'By hand.' },
    });
    const { id } = body.result.structuredContent;
    expect((await update({ id, body_md: 'v2' })).excerpt).toBe('By hand.');
    expect((await update({ id, body_md: 'v3', excerpt: '' })).excerpt).toBe('v3');
    expect((await update({ id, body_md: 'v4' })).excerpt).toBe('v4');
  });

  it('update_post honours expected_updated_at as an optimistic-concurrency check', async () => {
    const { body: created } = await rpc(author, 'tools/call', {
      name: 'create_post', arguments: { title: 'Concurrency check post', body_md: 'v1' },
    });
    const post = created.result.structuredContent;

    const { body: stale } = await rpc(author, 'tools/call', {
      name: 'update_post',
      arguments: { id: post.id, body_md: 'v2', expected_updated_at: '2020-01-01T00:00:00.000Z' },
    });
    expect(stale.result.isError).toBe(true);
    expect(JSON.parse(stale.result.content[0].text).error.code).toBe('conflict');

    const { body: fresh } = await rpc(author, 'tools/call', {
      name: 'update_post', arguments: { id: post.id, body_md: 'v2', expected_updated_at: post.updated_at },
    });
    expect(fresh.result.isError).toBeFalsy();
    expect(fresh.result.structuredContent.body_md).toBe('v2');
  });

  it('an author cannot edit another author\'s post', async () => {
    const { body } = await rpc(author, 'tools/call', {
      name: 'update_post', arguments: { slug: 'shipping-a-blog-on-cloudflare-workers', title: 'Hijacked' },
    });
    expect(body.result.isError).toBe(true);
    expect(JSON.parse(body.result.content[0].text).error.code).toBe('forbidden');
  });
});

/* --- Collections (migrations/0008_collections.sql) ------------------------- */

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

async function setCollectionsSetting(collections) {
  await env.DB.prepare(`UPDATE settings SET value = ? WHERE key = 'collections'`).bind(JSON.stringify(collections)).run();
}

describe('upload_media', () => {
  // The same real 12x7 PNG as src/admin-media.test.js.
  const PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAwAAAAHAQMAAAAGfD5nAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gccESQgBIauWgAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wNy0yOFQxNzozNjozMiswMDowMP7sXxMAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDctMjhUMTc6MzY6MzIrMDA6MDCPseevAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTA3LTI4VDE3OjM2OjMyKzAwOjAw2KTGcAAAAAtJREFUCNdjYMACAAAVAAEyHTlgAAAAAElFTkSuQmCC';
  // Bytes after a PNG's IEND are ignored by the parser, but give a test its own checksum.
  const pngBase64 = (seed) => btoa(`${atob(PNG_BASE64)}#${seed}`);
  const gpx = (seed) =>
    `<?xml version="1.0"?><gpx version="1.1"><!-- ${seed} --><trk><trkseg>` +
    Array.from({ length: 40 }, (_, i) => `<trkpt lat="${46.8 + i * 0.001}" lon="9.26"/>`).join('') +
    '</trkseg></trk></gpx>';

  async function upload(args, identity = author) {
    const { body } = await rpc(identity, 'tools/call', { name: 'upload_media', arguments: args });
    const { result } = body;
    return result.isError ? { error: JSON.parse(result.content[0].text).error } : { data: result.structuredContent };
  }

  it('is listed for authors but not for read-only callers', async () => {
    const names = async (identity) => (await rpc(identity, 'tools/list')).body.result.tools.map((t) => t.name);
    expect(await names(author)).toContain('upload_media');
    expect(await names({ ...author, author: { ...author.author, role: 'read' } })).not.toContain('upload_media');
  });

  it('stores GPX text, audits it, and the returned URL works in a gpx shortcode', async () => {
    const text = gpx('zürich');
    const { data } = await upload({ filename: 'Crap Sogn Gion.gpx', alt: ' Route map ', content: text });
    expect(data).toMatchObject({
      filename: 'crap-sogn-gion.gpx', content_type: 'application/gpx+xml', alt: 'Route map', uploaded_by: author.author.id,
    });
    const object = await env.MEDIA.get(data.key);
    expect(object.httpMetadata.contentType).toBe('application/gpx+xml');
    expect(await object.text()).toBe(text);

    const audit = await env.DB.prepare(`SELECT * FROM audit_log WHERE action = 'mcp.upload_media' AND entity_id = ?`).bind(data.key).first();
    expect(audit).toMatchObject({ via: 'mcp', actor: author.email });

    const { body } = await rpc(author, 'tools/call', {
      name: 'create_post', arguments: { title: 'Inline GPX route', body_md: `{{gpx: ${data.url}}}` },
    });
    const post = await env.DB.prepare(`SELECT body_html FROM posts WHERE id = ?`).bind(body.result.structuredContent.id).first();
    expect(post.body_html).toContain('data-track="');
  });

  it('stores a base64 PNG with its dimensions, typed from the bytes rather than the filename', async () => {
    const { data } = await upload({ filename: 'photo.jpg', alt: 'A photo', content_base64: pngBase64('typed') });
    expect(data).toMatchObject({ content_type: 'image/png', width: 12, height: 7 });
  });

  it('returns the existing item for bytes already in the library', async () => {
    const first = await upload({ filename: 'one.png', alt: 'First', content_base64: pngBase64('dupe') });
    const second = await upload({ filename: 'two.png', alt: 'Second', content_base64: pngBase64('dupe') });
    expect(second.data).toMatchObject({ key: first.data.key, filename: 'one.png', alt: 'First' });
  });

  it.each([
    ['missing alt', { filename: 'a.png', content_base64: PNG_BASE64 }, 'bad_request', 'alt'],
    ['missing filename', { alt: 'x', content_base64: PNG_BASE64 }, 'bad_request', 'filename'],
    ['no file', { filename: 'a.png', alt: 'x' }, 'bad_request', 'content'],
    ['both content fields', { filename: 'a.png', alt: 'x', content: 'x', content_base64: PNG_BASE64 }, 'bad_request', 'content_base64'],
    ['a non-string file', { filename: 'a.png', alt: 'x', content_base64: [1, 2] }, 'bad_request', 'content_base64'],
    ['invalid base64', { filename: 'a.png', alt: 'x', content_base64: 'not*base64' }, 'bad_request', 'content_base64'],
    ['a data: URL', { filename: 'a.png', alt: 'x', content_base64: `data:image/png;base64,${PNG_BASE64}` }, 'bad_request', 'content_base64'],
    ['SVG as base64', { filename: 'a.png', alt: 'x', content_base64: btoa('<svg onload="alert(1)"/>') }, 'unsupported_media_type', 'content_base64'],
    ['non-GPX text', { filename: 'a.gpx', alt: 'x', content: '<svg/>' }, 'unsupported_media_type', 'content'],
    ['GPX without a .gpx filename', { filename: 'a.xml', alt: 'x', content: gpx('name') }, 'unsupported_media_type', 'filename'],
    ['oversized text', { filename: 'a.gpx', alt: 'x', content: '<gpx>'.padEnd(2 * 1024 * 1024 + 1) }, 'payload_too_large', 'content'],
    ['oversized base64', { filename: 'a.png', alt: 'x', content_base64: 'A'.repeat(3 * 1024 * 1024) }, 'payload_too_large', 'content_base64'],
  ])('rejects %s, naming the field', async (_label, args, code, field) => {
    expect((await upload(args)).error).toMatchObject({ code, field });
  });

  it('tells the client what to do with a file that is too large', async () => {
    const { error } = await upload({ filename: 'a.gpx', alt: 'x', content: '<gpx>'.padEnd(2 * 1024 * 1024 + 1) });
    expect(error.message).toContain('upload_media_from_url');
  });
});

describe('upload_media_from_url', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('fetches, stores and audits a file, and returns the existing item the second time', async () => {
    const text = '<gpx version="1.1"><trk><trkseg><trkpt lat="46.8" lon="9.2"/></trkseg></trk></gpx>';
    vi.stubGlobal('fetch', async () => new Response(text, { headers: { 'Content-Type': 'application/octet-stream' } }));
    const upload = async (args) =>
      (await rpc(author, 'tools/call', { name: 'upload_media_from_url', arguments: args })).body.result.structuredContent;

    const first = await upload({ url: 'https://example.com/files/ride.gpx', alt: 'A ride' });
    expect(first).toMatchObject({ filename: 'ride.gpx', content_type: 'application/gpx+xml', alt: 'A ride', size_bytes: text.length });
    expect(await (await env.MEDIA.get(first.key)).text()).toBe(text);
    const second = await upload({ url: 'https://example.com/files/again.gpx', alt: 'Again' });
    expect(second).toMatchObject({ key: first.key, alt: 'A ride' });

    const { results } = await env.DB
      .prepare(`SELECT detail FROM audit_log WHERE action = 'mcp.upload_media_from_url' AND entity_id = ? ORDER BY rowid`)
      .bind(first.key)
      .all();
    expect(results.map((row) => JSON.parse(row.detail))).toEqual([{ filename: 'ride.gpx' }, { deduped: true }]);
  });
});

describe('list_collections', () => {
  it('is visible to every role, including read/author', async () => {
    await setCollectionsSetting([PROJECT_COLLECTION]);
    const { body } = await rpc(author, 'tools/list');
    expect(body.result.tools.map((t) => t.name)).toContain('list_collections');
  });

  it('returns the site\'s collection registry, field specs included', async () => {
    await setCollectionsSetting([PROJECT_COLLECTION]);
    const { body } = await rpc(author, 'tools/call', { name: 'list_collections', arguments: {} });
    // structuredContent must be a JSON object per the MCP spec — a bare
    // array fails schema validation client-side (confirmed against a real
    // MCP client), so this is wrapped the same way every other list_* tool's
    // array payload is.
    expect(body.result.structuredContent).toEqual({ data: [PROJECT_COLLECTION] });
  });

  it('returns { data: [] } when no collections are configured', async () => {
    await setCollectionsSetting([]);
    const { body } = await rpc(author, 'tools/call', { name: 'list_collections', arguments: {} });
    expect(body.result.structuredContent).toEqual({ data: [] });
  });
});

describe('update_site_settings — collections has a real schema, not {}', () => {
  it("tools/list exposes a structured schema for the collections property", async () => {
    const { body } = await rpc(owner, 'tools/list');
    const tool = body.result.tools.find((t) => t.name === 'update_site_settings');
    const schema = tool.inputSchema.properties.collections;
    expect(schema.type).toBe('array');
    expect(schema.items.required).toEqual(expect.arrayContaining(['type', 'label', 'base_path', 'layout', 'fields']));
    expect(schema.items.properties.layout.enum).toEqual(['grid', 'list']);
    expect(schema.items.properties.fields.items.properties.type.enum).toContain('enum');
  });

  it('a client can create a new collection through update_site_settings using only that schema', async () => {
    await setCollectionsSetting([]);
    const { body } = await rpc(owner, 'tools/call', {
      name: 'update_site_settings',
      arguments: { collections: [PROJECT_COLLECTION] },
    });
    expect(body.result.isError).toBeFalsy();

    const { body: listed } = await rpc(owner, 'tools/call', { name: 'list_collections', arguments: {} });
    expect(listed.result.structuredContent).toEqual({ data: [PROJECT_COLLECTION] });
  });
});

describe('update_site_settings — colours (#101)', () => {
  it('describes each colour, and sets and refuses them like the admin does', async () => {
    const { body } = await rpc(owner, 'tools/list');
    const { properties } = body.result.tools.find((t) => t.name === 'update_site_settings').inputSchema;
    for (const key of ['accent_light', 'accent_dark', 'header_light', 'header_dark']) {
      expect(properties[key].description).toContain('#rrggbb');
    }

    const update = (args) => rpc(owner, 'tools/call', { name: 'update_site_settings', arguments: args });
    const ok = await update({ accent_light: '#2a2f8f', header_light: '#2a2f8f' });
    expect(ok.body.result.isError).toBeFalsy();
    const refused = await update({ accent_light: '#ffc933' });
    expect(refused.body.result.isError).toBe(true);
    expect(JSON.stringify(refused.body.result)).toContain('1.5 to 1');
    await update({ accent_light: null, header_light: null });
  });
});

describe('update_site_settings — on/off settings', () => {
  const update = (args) => rpc(owner, 'tools/call', { name: 'update_site_settings', arguments: args });
  const stored = (key) => env.DB.prepare(`SELECT value FROM settings WHERE key = ?`).bind(key).first('value');

  it('declares them as booleans', async () => {
    const { body } = await rpc(owner, 'tools/list');
    const { properties } = body.result.tools.find((t) => t.name === 'update_site_settings').inputSchema;
    for (const key of ['allow_raw_html', 'feed_full_content', 'analytics_enabled', 'feedback_enabled']) {
      expect(properties[key]).toEqual({ type: 'boolean' });
    }
  });

  it('stores the text "true" and "false" as real booleans', async () => {
    await update({ feedback_enabled: 'true' });
    expect(await stored('feedback_enabled')).toBe('true'); // JSON true, not '"true"'
    await update({ feedback_enabled: 'false' });
    expect(await stored('feedback_enabled')).toBe('false');
  });

  it('refuses anything else and leaves the setting alone', async () => {
    await update({ feedback_enabled: false });
    for (const value of ['yes', 1, null]) {
      expect((await update({ feedback_enabled: value })).body.result.isError).toBe(true);
    }
    expect(await stored('feedback_enabled')).toBe('false');
  });
});

describe('create_post / update_post — post_type and type_fields', () => {
  it('create_post accepts a configured post_type and type_fields', async () => {
    await setCollectionsSetting([PROJECT_COLLECTION]);
    const { body } = await rpc(author, 'tools/call', {
      name: 'create_post',
      arguments: { title: 'MCP-created project', post_type: 'project', type_fields: { status: 'Live' } },
    });
    expect(body.result.isError).toBeFalsy();
    expect(body.result.structuredContent.post_type).toBe('project');
    expect(body.result.structuredContent.type_fields).toEqual({ status: 'Live' });
  });

  it('create_post rejects an unconfigured post_type', async () => {
    await setCollectionsSetting([]);
    const { body } = await rpc(author, 'tools/call', {
      name: 'create_post', arguments: { title: 'Bad type', post_type: 'project' },
    });
    expect(body.result.isError).toBe(true);
    expect(JSON.parse(body.result.content[0].text).error.field).toBe('post_type');
  });

  it('update_post can change type_fields but not post_type', async () => {
    await setCollectionsSetting([PROJECT_COLLECTION]);
    const { body: created } = await rpc(author, 'tools/call', {
      name: 'create_post',
      arguments: { title: 'MCP project to edit', post_type: 'project', type_fields: { status: 'Live' } },
    });
    const post = created.result.structuredContent;

    const { body: updated } = await rpc(author, 'tools/call', {
      name: 'update_post', arguments: { id: post.id, type_fields: { status: 'Archived' } },
    });
    expect(updated.result.isError).toBeFalsy();
    expect(updated.result.structuredContent.type_fields).toEqual({ status: 'Archived' });

    const { body: rejected } = await rpc(author, 'tools/call', {
      name: 'update_post', arguments: { id: post.id, post_type: 'post' },
    });
    expect(rejected.result.isError).toBe(true);
    expect(JSON.parse(rejected.result.content[0].text).error.field).toBe('post_type');
  });
});

describe('resources', () => {
  it('resources/list only offers style-guide', async () => {
    const { body } = await rpc(owner, 'resources/list');
    expect(body.result.resources.map((r) => r.uri)).toEqual(['blog://style-guide']);
  });

  it('resources/read returns the style guide text from settings', async () => {
    await rpc(owner, 'tools/call', { name: 'update_site_settings', arguments: { style_guide: 'Write short sentences.' } });
    const { body } = await rpc(owner, 'resources/read', { uri: 'blog://style-guide' });
    expect(body.result.contents[0].text).toBe('Write short sentences.');
  });

  it('an unknown resource uri is an error', async () => {
    const { body } = await rpc(owner, 'resources/read', { uri: 'blog://nope' });
    expect(body.error.code).toBe(-32602);
  });
});

describe('prompts', () => {
  it('prompts/list returns all five, unfiltered by role', async () => {
    const { body } = await rpc(author, 'prompts/list');
    expect(body.result.prompts.map((p) => p.name).sort()).toEqual(
      ['content_audit', 'draft_post', 'edit_post', 'suggest_tags', 'write_excerpt'].sort()
    );
  });

  it('write_excerpt embeds the real post body', async () => {
    const { body } = await rpc(owner, 'prompts/get', { name: 'write_excerpt', arguments: { slug: 'shipping-a-blog-on-cloudflare-workers' } });
    expect(body.result.messages[0].content.text).toContain('Shipping a blog on Cloudflare Workers');
  });

  it('edit_post 404s a slug that does not exist', async () => {
    const { body } = await rpc(owner, 'prompts/get', { name: 'edit_post', arguments: { slug: 'no-such-post', instruction: 'fix it' } });
    expect(body.error).toBeTruthy();
  });
});

describe('sessions', () => {
  it('a session id from one identity is rejected for another', async () => {
    const { sessionId } = await initialize(owner);
    const { res } = await rpc(editor, 'tools/list', undefined, { sessionId });
    expect(res.status).toBe(404);
  });

  it('DELETE ends a session', async () => {
    const { sessionId } = await initialize(owner);
    const ctx = createExecutionContext();
    const del = await handleMcp(
      new Request(`https://${ADMIN_HOST}/mcp`, { method: 'DELETE', headers: { 'Mcp-Session-Id': sessionId } }),
      new URL(`https://${ADMIN_HOST}/mcp`),
      { env, ctx, identity: owner }
    );
    await waitOnExecutionContext(ctx);
    expect(del.status).toBe(204);

    const row = await env.DB.prepare(`SELECT 1 FROM mcp_sessions WHERE id = ?`).bind(sessionId).first();
    expect(row).toBeFalsy();
  });
});

describe('protocol edge cases', () => {
  it('GET is not supported (no server-initiated messages to stream)', async () => {
    const ctx = createExecutionContext();
    const res = await handleMcp(
      new Request(`https://${ADMIN_HOST}/mcp`, { method: 'GET' }),
      new URL(`https://${ADMIN_HOST}/mcp`),
      { env, ctx, identity: owner }
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(405);
  });

  it('a notification (no id) gets 202 and no body', async () => {
    const res = await call(owner, rpcRequest('notifications/initialized', {}, { id: null }));
    expect(res.status).toBe(202);
    expect(await res.text()).toBe('');
  });

  it('an unknown method is a JSON-RPC method-not-found error', async () => {
    const { body } = await rpc(owner, 'tools/dance');
    expect(body.error.code).toBe(-32601);
  });

  it('malformed JSON is a parse error', async () => {
    const res = await call(owner, new Request(`https://${ADMIN_HOST}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json' }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe(-32700);
  });
});

describe('get_view_stats', () => {
  const TYPE = 'mcpviewsfixture';

  // Two pages of their own post_type so the seed posts stay out of the
  // assertions; views on fixed days so ranges are deterministic.
  async function seed() {
    await env.DB
      .prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('analytics_enabled', 'true', ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .bind(new Date().toISOString())
      .run();
    await env.DB.prepare(`DELETE FROM post_views`).run();
    for (const [id, title] of [['mv-a', 'Most read'], ['mv-b', 'Less read']]) {
      await env.DB
        .prepare(`
          INSERT OR IGNORE INTO posts (id, slug, title, body_md, status, author_id, created_at, updated_at, published_at, post_type)
          VALUES (?, ?, ?, 'Body', 'published', 'a1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?)
        `)
        .bind(id, id, title, TYPE)
        .run();
    }
    for (const [slug, day, times] of [['mv-a', '2026-08-10', 3], ['mv-a', '2026-07-10', 1], ['mv-b', '2026-08-11', 1]]) {
      for (let i = 0; i < times; i++) await recordView(env.DB, slug, day);
    }
  }

  const tool = async (identity, args) => (await rpc(identity, 'tools/call', { name: 'get_view_stats', arguments: args })).body.result;

  it('is a read tool every role sees', async () => {
    const { body } = await rpc(author, 'tools/list');
    const listed = body.result.tools.find((t) => t.name === 'get_view_stats');
    expect(listed.annotations.readOnlyHint).toBe(true);
  });

  it('ranks pages by views for a range, with previous-period counts and totals', async () => {
    await seed();
    const result = await tool(author, { range: 'custom', from: '2026-08-01', to: '2026-08-31', type: TYPE });
    expect(result.isError).toBeFalsy();
    const data = result.structuredContent;
    expect(data.range).toMatchObject({ from: '2026-08-01', to: '2026-08-31', previous: { from: '2026-07-01', to: '2026-07-31' } });
    expect(data.pages.map((p) => [p.slug, p.views, p.previous_views])).toEqual([['mv-a', 3, 1], ['mv-b', 1, 0]]);
    expect(data.totals).toMatchObject({ views: 4, previous_views: 1, pages_viewed: 2 });
    expect(data.counting).toBe(true);
    expect(data.note).toMatch(/floor/);
  });

  it('gives one page its totals and series when asked by slug', async () => {
    await seed();
    const { structuredContent: data } = await tool(owner, { slug: 'mv-a', range: 'custom', from: '2026-08-01', to: '2026-08-31' });
    expect(data.post).toMatchObject({ id: 'mv-a', title: 'Most read' });
    expect(data.totals).toEqual({ views: 3, previous_views: 1, all_time: 4, first_day: '2026-07-10' });
    expect(data.series.bucket).toBe('day');
    expect(data.series.points.find((p) => p.start === '2026-08-10').views).toBe(3);
  });

  it('returns actionable errors for a bad range, sort or slug', async () => {
    for (const [args, field] of [[{ range: 'forever' }, 'range'], [{ sort: 'slug' }, 'sort'], [{ slug: 'no-such-post' }, 'slug']]) {
      const result = await tool(author, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(JSON.parse(result.content[0].text).error.field).toBe(field);
    }
  });
});
