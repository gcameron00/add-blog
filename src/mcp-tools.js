/**
 * MCP tool catalog (Phase 6) — docs/mcp.md's "Tools" section made real.
 *
 * Every handler here is a small adapter over the same D1 queries and
 * validators the REST admin API (src/admin-posts.js, src/admin-media.js,
 * src/admin-settings.js) already uses — the rules an agent operates under
 * are the same rules a human editor is bound by because it is, literally,
 * the same code underneath, not a parallel implementation that could drift.
 *
 * A handler either returns `{ data, audit }` — `audit` is what
 * src/mcp.js writes to `audit_log` with `via = 'mcp'` after the call
 * succeeds, per docs/mcp.md ("every tool call writes an audit_log entry")
 * — or throws `McpToolError`, which src/mcp.js turns into a tool-level
 * error result (`isError: true`) carrying the same `code`/`field` shape
 * docs/api.md's REST errors use, so a model gets an equally actionable
 * failure either way.
 */

import { embedShortcodeReference, readingMinutes, slugify, wordCount } from '../assets/js/markdown.js';
import { excerptForUpdate, generateExcerpt } from './excerpt.js';
import {
  getAdminPostById,
  getAdminPostBySlug,
  insertPost,
  insertRevision,
  listAdminMedia,
  listAdminPosts,
  listAdminTags,
  listRevisions,
  searchAdminPosts,
  setPostTags,
  slugExists,
  uniqueSlug,
  updatePostRow,
} from './admin-db.js';
import { ALLOWED_TYPES, GPX_DECLARED_TYPES, MAX_UPLOAD_BYTES, mapMedia, storeMedia, uploadContentType } from './admin-media.js';
import { COLOUR_KEYS } from '../assets/js/colours.js';
import { BOOLEAN_KEYS, KNOWN_KEYS, updateSettings } from './admin-settings.js';
import { can } from './auth.js';
import { purgePostUrls } from './cache-purge.js';
import { findCollectionByType, resolveCollections } from './collections.js';
import { getSettings } from './db.js';
import { sanitizeFilename, sniffContentType } from './media-parse.js';
import { fetchMediaFromUrl } from './mcp-media-fetch.js';
import { looksLikeGpx, renderPostBody } from './track.js';
import { VIEW_RANGES, VIEW_SORTS, firstViewDay, postViewStats, resolveViewRange, viewStats } from './views.js';
import {
  ValidationError,
  validateBodyMd,
  validatePostType,
  validateScheduledFor,
  validateSlug,
  validateTags,
  validateTitle,
  validateTypeFields,
  validateVisibility,
} from './validate.js';

export class McpToolError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.field = extra.field;
    this.detail = extra.detail;
  }
}

function fail(code, message, extra) {
  throw new McpToolError(code, message, extra);
}

// read < author < editor < owner — matches assets/js/admin.js's MCP page,
// which renders this same ranking client-side so the "visible to you"
// column agrees with what tools/list actually returns.
const ROLE_RANK = { read: 0, author: 1, editor: 2, owner: 3 };

function requirePerm(identity, permission) {
  if (!can(identity.author.role, permission)) fail('forbidden', 'Your role cannot do this.');
}

function nowIso() {
  return new Date().toISOString();
}

async function computeContent(env, bodyMd, explicitExcerpt) {
  return {
    body_html: await renderPostBody(bodyMd, env),
    word_count: wordCount(bodyMd),
    reading_minutes: readingMinutes(bodyMd),
    excerpt: explicitExcerpt || generateExcerpt(bodyMd),
  };
}

async function resolvePost(db, { id, slug }) {
  if (!id && !slug) fail('bad_request', 'Provide either "id" or "slug".', { field: 'id' });
  const post = id ? await getAdminPostById(db, id) : await getAdminPostBySlug(db, slug);
  if (!post) fail('not_found', 'Post not found.', { field: id ? 'id' : 'slug' });
  return post;
}

function requirePostWriteAccess(identity, post) {
  requirePerm(identity, post.author.id === identity.author.id ? 'post.editOwn' : 'post.editOthers');
}

// Same reasoning as src/admin-posts.js's purgeIfPublic: postType defaults to
// 'post', which makes purgePostUrls's own default basePath exactly right;
// a collection item needs its own collection's base_path instead, resolved
// inside the waitUntil'd promise so this stays fire-and-forget.
function purgeIfNeeded(execCtx, env, { wasPublished, isPublished, slug, previousSlug, tags = [], postType = 'post' }) {
  if (!wasPublished && !isPublished) return;
  if (!env.PUBLIC_HOST) return;
  execCtx.waitUntil(
    (async () => {
      let basePath;
      if (postType !== 'post') {
        const settings = await getSettings(env.DB);
        const collection = findCollectionByType(resolveCollections(settings), postType);
        if (collection) basePath = collection.base_path;
      }
      await purgePostUrls(`https://${env.PUBLIC_HOST}`, { slug, previousSlug, tags, ...(basePath ? { basePath } : {}) });
    })()
  );
}

function postSummary(post) {
  const { body_md, body_html, ...summary } = post;
  return summary;
}

/* --- Reading ----------------------------------------------------------- */

async function listPosts(args, { env }) {
  const data = await listAdminPosts(env.DB, {
    status: args.status || 'all',
    tag: args.tag || undefined,
    author: args.author || undefined,
    type: args.type || undefined,
    sort: args.sort || 'updated',
    limit: args.limit,
    offset: args.offset,
  });
  return { data, audit: { action: 'mcp.list_posts' } };
}

async function getPost(args, { env }) {
  const post = await resolvePost(env.DB, args);
  const { revision_count, body_html, ...rest } = post;
  const result = args.include_html ? { ...rest, body_html } : rest;
  if (args.include_revisions) result.revisions = await listRevisions(env.DB, post.id);
  return { data: result, audit: { action: 'mcp.get_post', entity: 'post', entityId: post.id } };
}

async function searchPosts(args, { env }) {
  if (typeof args.query !== 'string' || !args.query.trim()) {
    fail('bad_request', 'query is required.', { field: 'query' });
  }
  const data = await searchAdminPosts(env.DB, { query: args.query.trim(), status: args.status, type: args.type || undefined, limit: args.limit });
  return { data, audit: { action: 'mcp.search_posts', detail: { query: args.query } } };
}

async function listTags(_args, { env }) {
  const rows = await listAdminTags(env.DB);
  // structuredContent (src/mcp.js's methodToolsCall) has to be a JSON object
  // per the MCP spec — a bare array fails client-side schema validation, so
  // this can't just be the array the way `data` reads elsewhere in this file.
  const data = { data: rows.map((row) => ({ slug: row.slug, name: row.name, post_count: row.post_count })) };
  return { data, audit: { action: 'mcp.list_tags' } };
}

async function listMedia(args, { env }) {
  const { data, page } = await listAdminMedia(env.DB, {
    q: args.query || undefined,
    type: args.type || undefined,
    limit: args.limit,
  });
  const mapped = data.map((row) => ({
    key: row.key,
    url: `/media/${row.key}`,
    filename: row.filename,
    content_type: row.content_type,
    width: row.width,
    height: row.height,
    alt: row.alt,
  }));
  return { data: { data: mapped, page }, audit: { action: 'mcp.list_media' } };
}

const SITE_SETTINGS_KEYS = ['site_title', 'site_description', 'site_url', 'timezone', 'posts_per_page'];

async function getSiteSettings(_args, { env }) {
  const settings = await getSettings(env.DB);
  const data = Object.fromEntries(SITE_SETTINGS_KEYS.map((key) => [key, settings[key]]));
  return { data, audit: { action: 'mcp.get_site_settings' } };
}

// Said on every get_view_stats answer so a model doesn't read the counts as
// complete, or read a quiet day as local-time midnight to midnight.
const VIEW_STATS_NOTE = 'Aggregate page views per UTC day, no visitor data. Readers without JavaScript or with a beacon-blocking extension are not counted, so treat the numbers as a floor.';

/**
 * The /admin/stats/ page's numbers for an agent: a ranked list of pages for
 * a range, or — given `slug`/`id` — one page's totals and per-day series.
 * Same src/views.js queries as GET /api/admin/stats/views(/:id), so the two
 * can't disagree.
 */
async function getViewStats(args, { env }) {
  let firstDay;
  try {
    firstDay = await firstViewDay(env.DB);
  } catch {
    fail('unavailable', 'View counting is not set up on this site (migrations/0009_post_views.sql has not been applied).');
  }
  let range;
  try {
    range = resolveViewRange({ range: args.range || '30d', from: args.from, to: args.to }, { firstDay });
  } catch (err) {
    if (err.status === 400) fail('bad_request', err.message, { field: err.field });
    throw err;
  }

  if (args.id || args.slug) {
    const post = await resolvePost(env.DB, args);
    const { totals, series, counting } = await postViewStats(env.DB, post.id, range);
    return {
      data: {
        range,
        post: { id: post.id, slug: post.slug, title: post.title, post_type: post.post_type, status: post.status, published_at: post.published_at },
        totals,
        series,
        counting,
        note: VIEW_STATS_NOTE,
      },
      audit: { action: 'mcp.get_view_stats', entity: 'post', entityId: post.id, detail: { range: range.key } },
    };
  }

  const sort = args.sort || 'views';
  if (!VIEW_SORTS.includes(sort)) fail('bad_request', `sort must be one of ${VIEW_SORTS.join(', ')}.`, { field: 'sort' });
  if (args.order && args.order !== 'asc' && args.order !== 'desc') fail('bad_request', 'order must be asc or desc.', { field: 'order' });
  const limit = Math.min(100, Math.max(1, Number(args.limit) || 20));
  const offset = Math.max(0, Number(args.offset) || 0);
  const result = await viewStats(env.DB, range, { type: args.type || 'all', sort, order: args.order, limit, offset });
  return {
    data: { range, pages: result.data, totals: result.totals, counting: result.counting, page: result.page, note: VIEW_STATS_NOTE },
    audit: { action: 'mcp.get_view_stats', detail: { range: range.key } },
  };
}

/* --- Writing ------------------------------------------------------------ */

/**
 * Same validation as src/admin-posts.js's own resolver — post_type checked
 * against the site's collections registry, then type_fields against that
 * specific collection's declared fields. Kept here rather than imported from
 * admin-posts.js (which has no exports meant for reuse outside its own route
 * dispatch) — same "thin adapter calling the same validators" shape as
 * every other tool in this file already uses.
 */
async function resolvePostTypeAndFields(env, postType, typeFields) {
  const settings = await getSettings(env.DB);
  const type = validatePostType(postType ?? 'post', settings);
  const collection = type === 'post' ? null : findCollectionByType(resolveCollections(settings), type);
  const fields = validateTypeFields(typeFields, collection?.fields);
  return { type, fields };
}

async function createPost(args, { env, identity }) {
  requirePerm(identity, 'post.editOwn');

  const title = validateTitle(args.title);
  const baseSlug = args.slug ? validateSlug(args.slug) : slugify(title);
  if (!baseSlug) fail('bad_request', 'Unable to derive a slug from the title.', { field: 'slug' });
  const slug = await uniqueSlug(env.DB, baseSlug);
  const bodyMd = validateBodyMd(args.body_md || '');
  const tags = validateTags(args.tags);
  const visibility = validateVisibility(args.visibility);
  const { type: postType, fields: typeFields } = await resolvePostTypeAndFields(env, args.post_type, args.type_fields);
  const { body_html, word_count, reading_minutes, excerpt } = await computeContent(env, bodyMd, args.excerpt?.trim());

  const post = {
    id: crypto.randomUUID(),
    slug,
    title,
    subtitle: args.subtitle || null,
    excerpt,
    body_md: bodyMd,
    body_html,
    // Forced regardless of what's passed — publishing is always its own
    // explicit call (publish_post), never a side effect of drafting. See
    // docs/mcp.md's "No tool both writes and publishes" design note.
    status: 'draft',
    visibility,
    author_id: identity.author.id,
    cover_key: args.cover_key || null,
    cover_alt: args.cover_alt || null,
    canonical_url: null,
    word_count,
    reading_minutes,
    post_type: postType,
    type_fields: postType === 'post' ? null : typeFields,
    created_at: nowIso(),
    updated_at: nowIso(),
    published_at: null,
    scheduled_for: null,
  };

  await insertPost(env.DB, post);
  if (tags.length) await setPostTags(env.DB, post.id, tags);
  await insertRevision(env.DB, { postId: post.id, title, bodyMd, authorId: identity.author.id, note: 'create' });

  const created = await getAdminPostById(env.DB, post.id);
  return { data: created, audit: { action: 'mcp.create_post', entity: 'post', entityId: post.id, detail: { title, slug } } };
}

async function updatePost(args, { env, ctx, identity }) {
  const post = await resolvePost(env.DB, args);
  requirePostWriteAccess(identity, post);

  if (args.expected_updated_at && args.expected_updated_at !== post.updated_at) {
    fail('conflict', 'This post changed since you last read it.', { detail: { current_updated_at: post.updated_at } });
  }

  const fields = {};
  const previousSlug = post.slug;

  // Same restriction as the REST API's PATCH (src/admin-posts.js): post_type
  // is fixed at create time, since changing it would change the post's URL
  // and its field contract out from under whatever's already stored.
  if (args.post_type !== undefined && args.post_type !== post.post_type) {
    fail('bad_request', 'post_type cannot be changed after creation — delete and recreate instead.', { field: 'post_type' });
  }
  if (args.type_fields !== undefined) {
    if (post.post_type === 'post') {
      fields.type_fields = null;
    } else {
      const settings = await getSettings(env.DB);
      const collection = findCollectionByType(resolveCollections(settings), post.post_type);
      fields.type_fields = JSON.stringify(validateTypeFields(args.type_fields, collection?.fields));
    }
  }

  if (args.title !== undefined) fields.title = validateTitle(args.title);
  if (args.slug !== undefined && args.slug !== post.slug) {
    const slug = validateSlug(args.slug);
    if (await slugExists(env.DB, slug, post.id)) {
      fail('slug_taken', `A post with the slug "${slug}" already exists.`, { field: 'slug' });
    }
    fields.slug = slug;
  }
  if (args.subtitle !== undefined) fields.subtitle = args.subtitle || null;
  if (args.visibility !== undefined) fields.visibility = validateVisibility(args.visibility);
  if (args.cover_key !== undefined) fields.cover_key = args.cover_key || null;
  if (args.cover_alt !== undefined) fields.cover_alt = args.cover_alt || null;
  if (args.canonical_url !== undefined) fields.canonical_url = args.canonical_url || null;

  let contentChanged = false;
  if (args.body_md !== undefined) {
    const bodyMd = validateBodyMd(args.body_md);
    Object.assign(fields, await computeContent(env, bodyMd, excerptForUpdate(post, bodyMd, args.excerpt)), { body_md: bodyMd });
    contentChanged = true;
  } else if (args.excerpt !== undefined) {
    fields.excerpt = excerptForUpdate(post, post.body_md, args.excerpt);
  }

  if (!Object.keys(fields).length && args.tags === undefined) {
    fail('bad_request', 'No recognised fields in the request.');
  }

  fields.updated_at = nowIso();
  await updatePostRow(env.DB, post.id, fields);
  if (args.tags !== undefined) await setPostTags(env.DB, post.id, validateTags(args.tags));

  if (contentChanged || fields.title !== undefined) {
    await insertRevision(env.DB, {
      postId: post.id, title: fields.title ?? post.title, bodyMd: fields.body_md ?? post.body_md,
      authorId: identity.author.id, note: 'save',
    });
  }

  const updated = await getAdminPostById(env.DB, post.id);
  purgeIfNeeded(ctx, env, {
    wasPublished: post.status === 'published', isPublished: updated.status === 'published',
    slug: updated.slug, previousSlug, tags: updated.tags.map((t) => t.slug), postType: updated.post_type,
  });

  return { data: updated, audit: { action: 'mcp.update_post', entity: 'post', entityId: post.id, detail: { fields: Object.keys(fields) } } };
}

/** A post_type's own public URL — `/posts/<slug>` for a real post, `<collection.base_path>/<slug>` for a collection item. */
async function publicUrlFor(env, postType, slug) {
  if (!env.PUBLIC_HOST) return null;
  let basePath = '/posts';
  if (postType !== 'post') {
    const settings = await getSettings(env.DB);
    const collection = findCollectionByType(resolveCollections(settings), postType);
    if (!collection) return null;
    basePath = collection.base_path;
  }
  return `https://${env.PUBLIC_HOST}${basePath}/${slug}`;
}

async function publishPost(args, { env, ctx, identity }) {
  const post = await resolvePost(env.DB, args);
  requirePerm(identity, 'post.publish');

  if (args.scheduled_for) {
    const scheduledFor = validateScheduledFor(args.scheduled_for);
    await updatePostRow(env.DB, post.id, { status: 'scheduled', scheduled_for: scheduledFor, updated_at: nowIso() });
  } else {
    await updatePostRow(env.DB, post.id, {
      status: 'published', published_at: post.published_at || nowIso(), scheduled_for: null, updated_at: nowIso(),
    });
  }

  const updated = await getAdminPostById(env.DB, post.id);
  purgeIfNeeded(ctx, env, {
    wasPublished: post.status === 'published', isPublished: updated.status === 'published',
    slug: updated.slug, tags: updated.tags.map((t) => t.slug), postType: updated.post_type,
  });

  const url = updated.status === 'published' ? await publicUrlFor(env, updated.post_type, updated.slug) : null;
  const data = { ...updated, url };
  return { data, audit: { action: 'mcp.publish_post', entity: 'post', entityId: post.id, detail: { scheduled_for: args.scheduled_for || null } } };
}

async function unpublishPost(args, { env, ctx, identity }) {
  const post = await resolvePost(env.DB, args);
  requirePerm(identity, 'post.publish');

  await updatePostRow(env.DB, post.id, { status: 'draft', scheduled_for: null, updated_at: nowIso() });
  const updated = await getAdminPostById(env.DB, post.id);
  purgeIfNeeded(ctx, env, {
    wasPublished: post.status === 'published', isPublished: false, slug: updated.slug, tags: updated.tags.map((t) => t.slug), postType: updated.post_type,
  });

  return { data: updated, audit: { action: 'mcp.unpublish_post', entity: 'post', entityId: post.id } };
}

async function deletePost(args, { env, ctx, identity }) {
  const post = await resolvePost(env.DB, args);
  requirePerm(identity, 'post.delete');

  // Soft delete only — hard deletion is not exposed over MCP at all (docs/mcp.md).
  await updatePostRow(env.DB, post.id, { status: 'archived', updated_at: nowIso() });
  purgeIfNeeded(ctx, env, {
    wasPublished: post.status === 'published', isPublished: false, slug: post.slug, tags: post.tags.map((t) => t.slug), postType: post.post_type,
  });

  return { data: { id: post.id, status: 'archived' }, audit: { action: 'mcp.delete_post', entity: 'post', entityId: post.id, detail: { title: post.title, slug: post.slug } } };
}

function requireAlt(args) {
  if (typeof args.alt !== 'string' || !args.alt.trim()) {
    fail('bad_request', 'alt is required — an upload with no alt text is rejected.', { field: 'alt' });
  }
}

/** The shared tail of both upload tools: store the validated file, and shape the result and its audit entry. */
async function storeUpload(action, { bytes, contentType, filename, alt }, { env, identity }) {
  const { media, created } = await storeMedia(env, { bytes, contentType, filename, alt: alt.trim(), uploadedBy: identity.author.id });
  return {
    data: await mapMedia(env.DB, media),
    audit: { action, entity: 'media', entityId: media.key, detail: created ? { filename } : { deduped: true } },
  };
}

const FETCHABLE_TYPES = new Set([...ALLOWED_TYPES, ...GPX_DECLARED_TYPES]);

async function uploadMediaFromUrl(args, { env, identity }) {
  requirePerm(identity, 'media.upload');

  if (typeof args.url !== 'string' || !args.url) fail('bad_request', 'url is required.', { field: 'url' });
  requireAlt(args);

  let bytes;
  let contentType;
  try {
    // The fetch also lets through the generic labels a .gpx file tends to
    // be served under; uploadContentType below then only keeps one of those
    // if the name and content really are GPX.
    ({ bytes, contentType } = await fetchMediaFromUrl(args.url, { allowedTypes: FETCHABLE_TYPES, maxBytes: MAX_UPLOAD_BYTES }));
  } catch (err) {
    fail(err.code || 'fetch_failed', err.message, { field: 'url' });
  }

  const filename = sanitizeFilename(args.filename || new URL(args.url).pathname.split('/').pop() || 'upload');
  contentType = uploadContentType(contentType, filename, bytes);
  if (!contentType) fail('unsupported_media_type', 'Not an allowed upload type (a GPX file needs a .gpx filename — pass "filename" if the URL has none).', { field: 'url' });

  return storeUpload('mcp.upload_media_from_url', { bytes, contentType, filename, alt: args.alt }, { env, identity });
}

// Inline content passes through the model as tokens, so this is far below
// MAX_UPLOAD_BYTES: room for a long GPX track or most web-sized images.
const MAX_INLINE_UPLOAD_BYTES = 2 * 1024 * 1024;

/** The one inline payload in `args`, as bytes, plus which field it came from. */
function inlineUploadBytes(args) {
  for (const field of ['content', 'content_base64']) {
    if (args[field] != null && typeof args[field] !== 'string') fail('bad_request', `${field} must be a string.`, { field });
  }
  if (args.content && args.content_base64) {
    fail('bad_request', 'Pass either content or content_base64, not both.', { field: 'content_base64' });
  }
  if (!args.content && !args.content_base64) {
    fail('bad_request', 'The file is required: pass content (GPX text) or content_base64 (images, PDFs).', { field: 'content' });
  }

  const field = args.content ? 'content' : 'content_base64';
  const tooLarge = () =>
    fail(
      'payload_too_large',
      `Inline uploads are capped at ${MAX_INLINE_UPLOAD_BYTES / (1024 * 1024)} MB. For a larger file (up to ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB), ` +
        'use upload_media_from_url if it is at a public https URL, or ask a person to upload it in the admin media library.',
      { field }
    );

  let bytes;
  if (field === 'content') {
    bytes = new TextEncoder().encode(args.content);
  } else {
    const base64 = args.content_base64.replace(/\s+/g, '');
    if (base64.length > Math.ceil(MAX_INLINE_UPLOAD_BYTES / 3) * 4) tooLarge(); // before spending anything on decoding it
    let binary;
    try {
      binary = atob(base64);
    } catch {
      fail('bad_request', 'content_base64 is not valid base64. Send standard base64 with no "data:" prefix.', { field });
    }
    bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  }
  if (bytes.byteLength > MAX_INLINE_UPLOAD_BYTES) tooLarge();
  return { bytes, field };
}

async function uploadMedia(args, { env, identity }) {
  requirePerm(identity, 'media.upload');

  if (typeof args.filename !== 'string' || !args.filename.trim()) fail('bad_request', 'filename is required.', { field: 'filename' });
  requireAlt(args);
  const { bytes, field } = inlineUploadBytes(args);

  // Only base64 can carry a binary file intact, so text is only ever GPX.
  const filename = sanitizeFilename(args.filename);
  const sniffed = field === 'content_base64' ? sniffContentType(bytes) : null;
  const contentType = uploadContentType(sniffed, filename, bytes);
  if (!contentType) {
    if (looksLikeGpx(bytes)) fail('unsupported_media_type', 'A GPX file needs a filename ending in .gpx.', { field: 'filename' });
    fail(
      'unsupported_media_type',
      field === 'content'
        ? 'content only accepts GPX text. Send an image or PDF as content_base64.'
        : 'Not an allowed upload type. Allowed: JPEG, PNG, WebP, AVIF, GIF, PDF and GPX, going by the bytes rather than the filename.',
      { field }
    );
  }

  return storeUpload('mcp.upload_media', { bytes, contentType, filename, alt: args.alt }, { env, identity });
}

async function updateSiteSettings(args, { env, ctx, identity }) {
  requirePerm(identity, 'settings.manage');
  const data = await updateSettings(env, ctx, args || {});
  return { data, audit: { action: 'mcp.update_site_settings', entity: 'settings', detail: { keys: Object.keys(args || {}) } } };
}

/**
 * Read-only — the site's collection registry, field specs included. Exists
 * so a client can discover valid post_type values and each one's
 * type_fields keys before calling create_post, rather than guessing or
 * failing a call first to find out.
 */
async function listCollections(_args, { env }) {
  const settings = await getSettings(env.DB);
  // Same reason as listTags above — resolveCollections returns a bare array,
  // which structuredContent can't be directly.
  return { data: { data: resolveCollections(settings) }, audit: { action: 'mcp.list_collections' } };
}

/* --- Catalog ------------------------------------------------------------- */

const str = (description) => ({ type: 'string', description });
const int = (description) => ({ type: 'integer', description });
const bool = (description) => ({ type: 'boolean', description });

// Shared with src/mcp.js's server `instructions` — both are derived from
// assets/js/markdown.js's provider table, so a new provider there is
// advertised everywhere without touching either call site.
const SHORTCODE_HINT = `Embed shortcodes, one per line: ${embedShortcodeReference()}.`;

/**
 * Structured schema for the `collections` settings key. On/off settings get a
 * boolean schema (without it, clients send the text "true"), colours a short
 * description, and most others an empty `{}` (see settingSchema below), but
 * `collections` is nested enough that a client has no
 * way to construct a valid one from the tool's one-line description alone.
 * Mirrors src/validate.js's validateCollections/validateFieldSpecs exactly
 * (SLUG_RE, BASE_PATH_RE, the 10-collection/20-field caps, the enum
 * values) — this is documentation, the validator is still the actual
 * authority, so keep the two in sync if either changes.
 */
const SLUG_PATTERN = '^[a-z0-9]+(-[a-z0-9]+)*$';
const BASE_PATH_PATTERN = '^/[a-z0-9]+(-[a-z0-9]+)*$';
// Shared by both upload tools' descriptions.
const LOCATION_NOTE =
  'If the result has has_location: true, the file says where the photo was taken and anyone who downloads it can read that — tell the user.';

function settingSchema(key) {
  if (key === 'collections') return COLLECTIONS_SCHEMA;
  if (BOOLEAN_KEYS.has(key)) return { type: 'boolean' };
  if (COLOUR_KEYS.includes(key)) return colourSchema(key);
  return {};
}

function colourSchema(key) {
  const [part, theme] = key.split('_');
  return {
    type: ['string', 'null'],
    description: part === 'accent'
      ? `Colour of links, buttons and tags on the ${theme} theme, as #rrggbb. Refused below a contrast of 4.5 to 1 with the page. null restores the default.`
      : `Background of the header bar on the ${theme} theme, as #rrggbb. Its text colour is chosen automatically. null restores the default.`,
  };
}

const COLLECTIONS_SCHEMA = {
  type: 'array',
  maxItems: 10,
  description:
    'The site\'s custom content types (e.g. "project"). Each becomes a post_type usable with create_post. ' +
    'An enum field\'s "options" is required and must be non-empty.',
  items: {
    type: 'object',
    required: ['type', 'label', 'base_path', 'layout', 'fields'],
    properties: {
      type: { type: 'string', pattern: SLUG_PATTERN, maxLength: 40, description: 'Slug-shaped, e.g. "project". Used as post_type. Immutable in practice — changing it orphans existing items.' },
      label: { type: 'string', maxLength: 60, description: 'Singular display name, e.g. "Project".' },
      label_plural: { type: 'string', maxLength: 60, description: 'Plural display name, e.g. "Projects". Defaults to label.' },
      base_path: { type: 'string', pattern: BASE_PATH_PATTERN, description: 'URL prefix for the index and item pages, e.g. "/portfolio". Must not collide with a reserved path (/posts, /admin, /api, …).' },
      legacy_path: { type: 'string', pattern: BASE_PATH_PATTERN, description: 'Optional old URL prefix that 301s to base_path, e.g. "/project".' },
      index_title: { type: 'string', maxLength: 60, description: 'Collection title — used as the nav link text (when nav is enabled), the index page heading, and in "All ⟨title⟩" wording. Defaults to label_plural.' },
      layout: { type: 'string', enum: ['grid', 'list'], description: 'Index page layout.' },
      in_feed: { type: 'boolean', description: 'Include items in RSS/Atom. Default false.' },
      in_sitemap: { type: 'boolean', description: 'Include items in sitemap.xml. Default false.' },
      nav: {
        type: 'object',
        properties: { header: { type: 'boolean' }, footer: { type: 'boolean' } },
        description: 'Whether the index page gets a header/footer nav link.',
      },
      fields: {
        type: 'array',
        maxItems: 20,
        description: 'The extra fields an item of this type has, beyond title/body/cover.',
        items: {
          type: 'object',
          required: ['key', 'label', 'type', 'display'],
          properties: {
            key: { type: 'string', pattern: SLUG_PATTERN, maxLength: 40, description: 'type_fields key, e.g. "status".' },
            label: { type: 'string', maxLength: 60, description: 'Field label shown in the UI.' },
            type: { type: 'string', enum: ['text', 'enum', 'tags', 'url', 'date', 'number'], description: 'Value shape. "enum" requires non-empty "options". "number" values are stored as JSON numbers (numeric strings are coerced).' },
            options: { type: 'array', items: { type: 'string' }, description: 'Allowed values — required, non-empty, only for type "enum".' },
            unit: { type: 'string', maxLength: 20, description: 'Optional, only for type "number" — shown after the value by the "number" display, e.g. "km", "m", "min", "CHF".' },
            display: { type: 'string', enum: ['badge', 'chips', 'link', 'text', 'date', 'number'], description: 'How the value renders on the public site. Use "number" for number fields (formatted, with the unit).' },
          },
        },
      },
    },
  },
};

export const TOOLS = [
  {
    name: 'list_posts',
    minRole: 'read',
    description: (site) => `Browse posts on ${site} with filters. Returns metadata only — no bodies.`,
    inputSchema: {
      type: 'object',
      properties: {
        status: { ...str('Filter by status.'), enum: ['draft', 'scheduled', 'published', 'archived', 'all'] },
        tag: str('Filter by tag slug.'),
        author: str('Filter by author id.'),
        type: str('Filter by post_type (default "post"; "all" for every type, including collection items). See list_collections for the site\'s configured types.'),
        limit: int('Max results (default 20, max 100).'),
        offset: int('Pagination offset.'),
        sort: { ...str('Sort order.'), enum: ['newest', 'oldest', 'updated'] },
      },
    },
    annotations: { readOnlyHint: true },
    handler: listPosts,
  },
  {
    name: 'get_post',
    minRole: 'read',
    description: (site) => `Fetch one full post from ${site} by slug or id. Returns Markdown by default.`,
    inputSchema: {
      type: 'object',
      properties: {
        slug: str('Post slug.'),
        id: str('Post id.'),
        include_html: bool('Also include rendered body_html (default false).'),
        include_revisions: bool('Also include the revision list (default false).'),
      },
    },
    annotations: { readOnlyHint: true },
    handler: getPost,
  },
  {
    name: 'search_posts',
    minRole: 'read',
    description: (site) => `Full-text search over ${site}'s posts. Returns matches with a highlighted snippet.`,
    inputSchema: {
      type: 'object',
      properties: {
        query: str('Search text (required).'),
        status: { ...str('Filter by status.'), enum: ['draft', 'scheduled', 'published', 'archived', 'all'] },
        type: str('Filter by post_type (default "post"; "all" for every type).'),
        limit: int('Max results (default 20, max 50).'),
      },
      required: ['query'],
    },
    annotations: { readOnlyHint: true },
    handler: searchPosts,
  },
  {
    name: 'list_tags',
    minRole: 'read',
    description: (site) => `All tags on ${site} with post counts.`,
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    handler: listTags,
  },
  {
    name: 'list_media',
    minRole: 'read',
    description: (site) => `${site}'s media library — keys, public URLs, dimensions and alt text, so a post can reference an existing image instead of a new upload.`,
    inputSchema: {
      type: 'object',
      properties: { query: str('Filter by filename/alt text.'), type: str('Filter by content type prefix, e.g. "image".'), limit: int('Max results (default 50, max 200).') },
    },
    annotations: { readOnlyHint: true },
    handler: listMedia,
  },
  {
    name: 'get_site_settings',
    minRole: 'read',
    description: (site) => `${site}'s title, description, URL, timezone and posts-per-page — context before drafting.`,
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    handler: getSiteSettings,
  },
  {
    name: 'list_collections',
    minRole: 'read',
    description: (site) => `${site}'s configured collections (custom content types, e.g. "project") — each one's type and field specs, so a valid post_type/type_fields can be built before calling create_post.`,
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    handler: listCollections,
  },
  {
    name: 'get_view_stats',
    minRole: 'read',
    description: (site) => `Page views on ${site}: without slug/id, pages ranked by views over a date range (every published post and collection item, zero views included) with totals and the change on the previous period; with slug or id, that one page's totals, all-time views and views per day/week/month. Aggregate counts only.`,
    inputSchema: {
      type: 'object',
      properties: {
        range: { ...str('Date range (default "30d"). Rolling ranges end today (UTC); "custom" needs from and to.'), enum: VIEW_RANGES },
        from: str('Start day, YYYY-MM-DD, inclusive — range "custom" only.'),
        to: str('End day, YYYY-MM-DD, inclusive — range "custom" only.'),
        slug: str('One page by slug — returns its totals and series instead of the ranked list.'),
        id: str('One page by id — as slug.'),
        type: str('Filter the list by post_type (default "all"; "post", or a collection type from list_collections).'),
        sort: { ...str('List order (default "views").'), enum: VIEW_SORTS },
        order: { ...str('Default: desc for views and published, asc for title.'), enum: ['asc', 'desc'] },
        limit: int('Max pages listed (default 20, max 100).'),
        offset: int('Pagination offset.'),
      },
    },
    annotations: { readOnlyHint: true },
    handler: getViewStats,
  },
  {
    name: 'create_post',
    minRole: 'author',
    description: (site) => `Create a new post (or collection item) on ${site}. Always created as a draft, regardless of any status passed — publishing is always a separate call.`,
    inputSchema: {
      type: 'object',
      properties: {
        title: str('Post title (required).'),
        body_md: str(`Body in Markdown. ${SHORTCODE_HINT}`),
        subtitle: str('Subtitle.'),
        excerpt: str('Excerpt — generated from the body if omitted.'),
        slug: str('Slug — derived from the title if omitted.'),
        tags: { type: 'array', items: { type: 'string' }, description: 'Tag names (created if new).' },
        cover_key: str('R2 key of an existing media item to use as the cover.'),
        cover_alt: str('Alt text for the cover.'),
        visibility: { ...str('public (default) or unlisted.'), enum: ['public', 'unlisted'] },
        post_type: str('"post" (default) or one of the site\'s configured collection types — see list_collections.'),
        type_fields: { type: 'object', description: 'Field values for a collection item, keyed by that collection\'s field keys (see list_collections). Ignored for post_type "post".' },
      },
      required: ['title'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    handler: createPost,
  },
  {
    name: 'update_post',
    minRole: 'author',
    description: (site) => `Edit a post on ${site} by slug or id. Cannot change status (use publish_post/unpublish_post/delete_post) or post_type (delete and recreate instead). Pass expected_updated_at to fail with a conflict instead of overwriting a change made since you last read the post.`,
    inputSchema: {
      type: 'object',
      properties: {
        slug: str('Post slug.'),
        id: str('Post id.'),
        title: str('New title.'),
        body_md: str(`New body in Markdown. ${SHORTCODE_HINT}`),
        subtitle: str('New subtitle.'),
        excerpt: str('New excerpt. If omitted, a hand-written one is kept and a generated one follows the body; send an empty string to generate one.'),
        cover_key: str('New cover R2 key.'),
        cover_alt: str('New cover alt text.'),
        canonical_url: str('Canonical URL, when cross-posted from elsewhere.'),
        tags: { type: 'array', items: { type: 'string' }, description: 'Replaces the full tag set.' },
        visibility: { ...str('public or unlisted.'), enum: ['public', 'unlisted'] },
        type_fields: { type: 'object', description: 'Replaces the collection item\'s field values (see list_collections). Ignored for post_type "post".' },
        expected_updated_at: str('The updated_at you last read — enables the conflict check.'),
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    handler: updatePost,
  },
  {
    name: 'publish_post',
    minRole: 'editor',
    description: (site) => `Publish a post on ${site} now, or pass scheduled_for to schedule it instead. Returns the live URL.`,
    inputSchema: {
      type: 'object',
      properties: { slug: str('Post slug.'), id: str('Post id.'), scheduled_for: str('ISO 8601 timestamp in the future — schedules instead of publishing immediately.') },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    handler: publishPost,
  },
  {
    name: 'unpublish_post',
    minRole: 'editor',
    description: (site) => `Return a published or scheduled post on ${site} to draft.`,
    inputSchema: { type: 'object', properties: { slug: str('Post slug.'), id: str('Post id.') } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    handler: unpublishPost,
  },
  {
    name: 'delete_post',
    minRole: 'editor',
    description: (site) => `Soft-delete a post on ${site} to archived. Hard deletion is not exposed over MCP — that stays a deliberate human action in the admin UI.`,
    inputSchema: { type: 'object', properties: { slug: str('Post slug.'), id: str('Post id.') } },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    handler: deletePost,
  },
  {
    name: 'upload_media',
    minRole: 'author',
    description: (site) => `Store a file you have, or have just generated, in ${site}'s media library, sent inline: a GPX track as text in content, or an image or PDF as base64 in content_base64 (exactly one of the two). alt text is required. Capped at ${MAX_INLINE_UPLOAD_BYTES / (1024 * 1024)} MB; for a file already at a public URL, or a larger one, use upload_media_from_url. A GPX file is then embedded in a post with the {{gpx: <media url path>}} shortcode. ${LOCATION_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        filename: str('Filename (required). A GPX file\'s must end in .gpx.'),
        alt: str('Alt text (required).'),
        content: str('The file as plain text — GPX only.'),
        content_base64: str('The file as standard base64, with no "data:" prefix — images and PDFs.'),
      },
      required: ['filename', 'alt'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    handler: uploadMedia,
  },
  {
    name: 'upload_media_from_url',
    minRole: 'author',
    description: (site) => `Fetch an image, PDF or GPX track from a URL and store it in ${site}'s media library. alt text is required. Only https URLs are fetched. A GPX file is then embedded in a post with the {{gpx: <media url path>}} shortcode. ${LOCATION_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: { url: str('https:// URL to fetch (required).'), alt: str('Alt text (required).'), filename: str('Filename — derived from the URL if omitted.') },
      required: ['url', 'alt'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: uploadMediaFromUrl,
  },
  {
    name: 'update_site_settings',
    minRole: 'owner',
    description: (site) => `Partially update ${site}'s settings object (${[...KNOWN_KEYS].join(', ')}).`,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries([...KNOWN_KEYS].map((key) => [
        key,
        settingSchema(key),
      ])),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    handler: updateSiteSettings,
  },
];

const TOOLS_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

export function toolsForRole(role) {
  const rank = ROLE_RANK[role] ?? 0;
  return TOOLS.filter((tool) => ROLE_RANK[tool.minRole] <= rank);
}

export function isWriteTool(name) {
  const tool = TOOLS_BY_NAME.get(name);
  return Boolean(tool) && tool.minRole !== 'read';
}

/**
 * Runs `name` with `args` if the caller's role can see it — re-checked here,
 * not just trusted from whatever `tools/list` returned earlier, since a
 * client is free to call a tool it was never shown.
 */
export async function callTool(name, args, callCtx) {
  const tool = TOOLS_BY_NAME.get(name);
  if (!tool) fail('not_found', `Unknown tool: "${name}".`);
  if (ROLE_RANK[tool.minRole] > (ROLE_RANK[callCtx.identity.author.role] ?? 0)) {
    fail('forbidden', 'Your role cannot use this tool.');
  }

  try {
    return await tool.handler(args || {}, callCtx);
  } catch (err) {
    if (err instanceof McpToolError) throw err;
    if (err instanceof ValidationError) throw new McpToolError(err.code, err.message, { field: err.field });
    throw err;
  }
}
