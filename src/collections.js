/**
 * Collections (custom content types) — pure functions over data, no D1/R2
 * access, mirroring how src/site-template.js is structured. A "collection"
 * is one entry of the `collections` settings array (migrations/0008); see
 * docs/vibecode-migration.md for the shape and the design rationale.
 *
 * Every renderer here treats its input as untrusted (it ultimately comes
 * from a `type_fields` JSON column an editor filled in) — every value goes
 * through escapeHtml, and `layout`/`display` are always looked up against
 * the fixed registries below rather than used to build a selector or class
 * name directly.
 */
import { escapeHtml, slugify } from '../assets/js/markdown.js';

export const LAYOUTS = ['grid', 'list'];
export const FIELD_DISPLAYS = ['badge', 'chips', 'link', 'text', 'date', 'number'];

/**
 * Parses/validates settings.collections defensively — same posture as
 * src/site-template.js's resolveNavConfig: malformed or missing input never
 * throws, it just resolves to "the feature is off" ([]). src/db.js's
 * getSettings already JSON.parses the raw column value, falling back to the
 * raw string on a parse failure, so this has to tolerate either shape.
 */
export function resolveCollections(settings) {
  let raw = settings?.collections;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (c) =>
      c &&
      typeof c === 'object' &&
      !Array.isArray(c) &&
      typeof c.type === 'string' &&
      c.type &&
      typeof c.base_path === 'string' &&
      c.base_path.startsWith('/') &&
      Array.isArray(c.fields)
  );
}

function trimTrailingSlash(path) {
  return String(path).replace(/\/+$/, '') || '/';
}

/** Longest-base_path-prefix match — so a collection at /portfolio doesn't shadow one at /portfolio-extra, or vice versa. */
export function findCollectionByPath(collections, pathname) {
  const normalized = trimTrailingSlash(pathname);
  let best = null;
  let bestLength = -1;
  for (const collection of collections) {
    const base = trimTrailingSlash(collection.base_path);
    if (base === '/') continue; // never a valid base_path — validateCollections rejects it anyway
    if (normalized === base || normalized.startsWith(`${base}/`)) {
      if (base.length > bestLength) {
        best = collection;
        bestLength = base.length;
      }
    }
  }
  return best;
}

/** Matches a collection's legacy_path exactly, with or without a trailing slash — same shape as src/pages.js's handleLegacyPostRedirect matching /post or /post/. */
export function findCollectionByLegacyPath(collections, pathname) {
  return (
    collections.find(
      (c) => typeof c.legacy_path === 'string' && c.legacy_path && (pathname === c.legacy_path || pathname === `${c.legacy_path}/`)
    ) || null
  );
}

export function findCollectionByType(collections, type) {
  return collections.find((c) => c.type === type) || null;
}

/* --- Field rendering -------------------------------------------------------
 * Each renders a single value already known to be present (renderFieldPanel
 * filters out missing/empty ones before calling in) — a field an item
 * doesn't carry just omits its row rather than rendering something empty.
 */

export function renderStatusBadge(value) {
  const text = String(value);
  return `<span class="status-badge status-badge--${escapeHtml(slugify(text))}">${escapeHtml(text)}</span>`;
}

export function renderFieldChips(value) {
  const items = Array.isArray(value) ? value : String(value).split(',').map((v) => v.trim()).filter(Boolean);
  if (!items.length) return '';
  return `<span class="field-chips">${items.map((v) => `<span class="chip">${escapeHtml(String(v))}</span>`).join('')}</span>`;
}

export function renderFieldLink(value) {
  const href = escapeHtml(String(value));
  return `<a class="field-link" href="${href}" target="_blank" rel="noopener noreferrer">${href}</a>`;
}

function renderFieldDate(value) {
  const text = escapeHtml(String(value));
  return `<time datetime="${text}">${text}</time>`;
}

function renderFieldText(value) {
  return escapeHtml(String(value));
}

// Same fixed 'en-US' locale as formatDate below, so numbers and dates on one
// page read consistently. maximumFractionDigits raised from the default 3 so
// a small value (0.0005) isn't rounded to 0.
const NUMBER_FORMAT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 10 });

/**
 * Formatted number plus the field's unit, joined by a non-breaking space so
 * "12.4 km" never wraps mid-value. A value that isn't a finite number (e.g.
 * text stored before the field was switched to type "number") renders as
 * plain text, without the unit — appending "km" to arbitrary text could
 * misstate it.
 */
function renderFieldNumber(value, spec) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return renderFieldText(value);
  const unit = typeof spec?.unit === 'string' && spec.unit.trim() ? `\u00a0${escapeHtml(spec.unit.trim())}` : '';
  return `${NUMBER_FORMAT.format(value)}${unit}`;
}

const FIELD_RENDERERS = {
  badge: renderStatusBadge,
  chips: renderFieldChips,
  link: renderFieldLink,
  date: renderFieldDate,
  text: renderFieldText,
  number: renderFieldNumber,
};

function formatDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric' });
}

/** One label/value row, same markup renderFieldRows produces — used for the Published/Updated rows renderCollectionItem prepends, which aren't part of type_fields. */
function renderDateRow(label, iso) {
  return `
    <div class="field-row">
      <span class="field-row__label">${escapeHtml(label)}</span>
      <span class="field-row__value"><time datetime="${escapeHtml(iso)}">${formatDate(iso)}</time></span>
    </div>`;
}

/**
 * `typeFields` is the item's parsed type_fields object; `fieldSpecs` is the
 * collection's `fields` array. Only fields both declared in the spec *and*
 * present (non-null, non-empty) on the item get a row — an item missing a
 * given key omits that row rather than rendering an empty one. Returns just
 * the `.field-row`s, unwrapped — renderFieldPanel (cards) and
 * renderCollectionItem (detail page, which prepends Published/Updated rows
 * of its own) each wrap this in their own `.field-panel`.
 */
function renderFieldRows(typeFields, fieldSpecs) {
  if (!typeFields || typeof typeFields !== 'object' || !Array.isArray(fieldSpecs) || !fieldSpecs.length) return '';
  return fieldSpecs
    .filter((spec) => spec && typeof spec.key === 'string' && typeFields[spec.key] !== undefined && typeFields[spec.key] !== null && typeFields[spec.key] !== '')
    .map((spec) => {
      const render = FIELD_RENDERERS[spec.display] || renderFieldText;
      return `
        <div class="field-row">
          <span class="field-row__label">${escapeHtml(spec.label || spec.key)}</span>
          <span class="field-row__value">${render(typeFields[spec.key], spec)}</span>
        </div>`;
    })
    .join('');
}

/** Card/list-row version — just the declared type_fields, no dates. Unchanged behavior from before the Published/Updated split above. */
export function renderFieldPanel(typeFields, fieldSpecs) {
  const rows = renderFieldRows(typeFields, fieldSpecs);
  return rows ? `<div class="field-panel">${rows}</div>` : '';
}

/* --- Item rendering --------------------------------------------------------- */

function itemHref(item, collection) {
  return `${escapeHtml(trimTrailingSlash(collection.base_path))}/${encodeURIComponent(item.slug)}`;
}

function renderItemCard(item, collection) {
  const cover = item.cover
    ? `<img class="item-card__cover" src="${escapeHtml(item.cover.url)}" alt="${escapeHtml(item.cover.alt || '')}">`
    : '';
  const excerpt = item.excerpt ? `<p class="item-card__excerpt">${escapeHtml(item.excerpt)}</p>` : '';
  return `
    <li class="item-card">
      <a class="item-card__link" href="${itemHref(item, collection)}">
        ${cover}
        <h3 class="item-card__title">${escapeHtml(item.title)}</h3>
        ${excerpt}
      </a>
      ${renderFieldPanel(item.type_fields, collection.fields)}
    </li>`;
}

function renderItemRow(item, collection) {
  return `
    <li class="collection-list__item">
      <a class="collection-list__link" href="${itemHref(item, collection)}">${escapeHtml(item.title)}</a>
      ${renderFieldPanel(item.type_fields, collection.fields)}
    </li>`;
}

/**
 * The visitor-facing name of a collection — nav link text, index heading,
 * empty-state and back-link wording all resolve through this one chain, so
 * a site owner sets one field (`index_title`, labelled "Collection title"
 * in the admin UI) rather than juggling separate nav/heading text that could
 * silently drift apart. `label`/`label_plural` are admin-only bookkeeping
 * (field-row fallbacks, the post-list type badge) once this is set.
 */
export function collectionTitle(collection, fallback = 'items') {
  return collection.index_title || collection.label_plural || collection.label || fallback;
}

function emptyState(collection) {
  return `<p class="muted">No ${escapeHtml(collectionTitle(collection))} yet.</p>`;
}

export function renderCollectionGrid(items, collection) {
  if (!items.length) return emptyState(collection);
  return `<ul class="collection-grid">${items.map((item) => renderItemCard(item, collection)).join('')}</ul>`;
}

export function renderCollectionList(items, collection) {
  if (!items.length) return emptyState(collection);
  return `<ul class="collection-list">${items.map((item) => renderItemRow(item, collection)).join('')}</ul>`;
}

// The layout registry — collection.layout picks which of the two renderers
// above runs; anything unrecognised (or absent) falls back to grid, same
// non-fatal-default posture as everything else in this file.
const LAYOUT_RENDERERS = { grid: renderCollectionGrid, list: renderCollectionList };

export function renderCollectionIndex(items, collection) {
  const render = LAYOUT_RENDERERS[collection.layout] || renderCollectionGrid;
  return render(items, collection);
}

/**
 * Full detail view for one item — cover, title, meta panel, body, back-link.
 * Mirrors src/pages.js's renderArticle, but the meta panel is one boxed
 * group (Published/Updated plus every declared type_fields row) rather than
 * renderArticle's separate `.byline` — collection items don't have an
 * author to show alongside the date, so a plain byline row would be mostly
 * empty; folding the date into the same panel as status/tech/links reads
 * as one "about this item" block instead of two half-empty ones.
 */
export function renderCollectionItem(item, collection, feedback = '') {
  const cover = item.cover
    ? `<img class="article-cover" src="${escapeHtml(item.cover.url)}" alt="${escapeHtml(item.cover.alt || '')}">`
    : '';
  const label = escapeHtml(collectionTitle(collection).toLowerCase());

  const dateRows =
    (item.published_at ? renderDateRow('Published', item.published_at) : '') +
    (item.updated_at && item.updated_at !== item.published_at ? renderDateRow('Updated', item.updated_at) : '');
  const fieldRows = renderFieldRows(item.type_fields, collection.fields);
  const metaPanel = dateRows || fieldRows ? `<div class="field-panel field-panel--boxed">${dateRows}${fieldRows}</div>` : '';

  return `
    <header class="article-header">
      <h1>${escapeHtml(item.title)}</h1>
      ${item.subtitle ? `<p class="subtitle">${escapeHtml(item.subtitle)}</p>` : ''}
    </header>
    ${cover}
    ${metaPanel}
    <div class="prose">${item.body_html || ''}</div>
    <footer class="article-footer">
      <p class="small muted" style="margin-top:1rem"><a href="${escapeHtml(trimTrailingSlash(collection.base_path))}/">← All ${label}</a></p>
      ${feedback}
    </footer>
  `;
}
