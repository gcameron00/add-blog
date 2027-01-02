/**
 * Shared HTML templating for the public static pages (home, post, archive,
 * tags, about, 404) — all Phase 1 static files, none originally aware of the
 * settings table. Every one repeats the literal "The add-blog Journal"
 * wherever the site's name shows up (title suffix, header wordmark, footer
 * copyright, the homepage's og:title, the RSS <link>'s title attribute) — a
 * single global string replace covers all of them at once rather than a
 * separate regex per element per page.
 *
 * Every one also links "Admin" in its footer to the literal path `/admin/`,
 * which 404s on the public host by design (src/index.js's isAdminOnlyPath —
 * the admin app only lives on env.ADMIN_HOST, e.g. blog-admin.mysite.com).
 * settings.admin_url is the owner-configured origin of that admin host
 * (admin/settings/index.html has the field); rewritten to an absolute link
 * here so "Admin" actually goes somewhere instead of always 404ing. Left as
 * the bare `/admin/` path if admin_url hasn't been set yet, same as today.
 *
 * Also regenerates the header/footer `<nav>` blocks from settings.nav_config
 * (owner-configurable per-feature enable + header/footer placement, plus
 * custom links — admin/settings/index.html's "Navigation" card) so all 6
 * pages stay in sync with one edit instead of six.
 */
import { browserThemeColours, siteColourCss } from '../assets/js/colours.js';
import { escapeHtml } from '../assets/js/markdown.js';
import { collectionTitle, resolveCollections } from './collections.js';

const DEFAULT_TITLE = 'The add-blog Journal';

// Reproduces today's hardcoded markup exactly (verified against index.html,
// archive/, tags/, about/, post/, 404.html): header has Posts/Archive/
// Tags/About in that order; footer has About/Archive/RSS (Tags was never in
// the footer). `posts` has no `enabled`/`footer` — it's the homepage post
// list, can't be disabled, was never a footer link. A totally-missing
// `nav_config` settings row resolves to exactly this, so existing sites see
// no change until the owner edits it.
const DEFAULT_NAV_CONFIG = {
  features: {
    posts: { header: true },
    archive: { enabled: true, header: true, footer: true },
    tags: { enabled: true, header: true, footer: false },
    about: { enabled: true, header: true, footer: true },
    rss: { enabled: true, header: false, footer: true },
  },
  custom_links: [],
};

const FEATURE_ORDER = ['posts', 'archive', 'tags', 'about', 'rss'];
const FEATURE_LABEL = { posts: 'Posts', archive: 'Archive', tags: 'Tags', about: 'About', rss: 'RSS' };
const FEATURE_HREF = { posts: '/', archive: '/archive/', tags: '/tags/', about: '/about/', rss: '/feed.xml' };

/** Merges a stored (possibly partial/absent) nav_config under the defaults above. */
export function resolveNavConfig(settings) {
  const raw = settings.nav_config;
  const features = {};
  for (const key of FEATURE_ORDER) {
    features[key] = { ...DEFAULT_NAV_CONFIG.features[key], ...((raw && raw.features && raw.features[key]) || {}) };
  }
  const custom_links = Array.isArray(raw?.custom_links) ? raw.custom_links : [];
  return { features, custom_links };
}

/** Does this feature's route/content exist at all? (posts can't be disabled — always true.) */
export function isFeatureEnabled(settings, feature) {
  const nav = resolveNavConfig(settings);
  const flags = nav.features[feature];
  return !flags || flags.enabled !== false;
}

/** Reader feedback (#73, src/feedback.js) is opt-in: only a literal `true` turns it on. */
export function isFeedbackEnabled(settings) {
  return settings.feedback_enabled === true;
}

function navLink(url, name) {
  return `<a href="${escapeHtml(url)}">${escapeHtml(name)}</a>`;
}

// Appended after the fixed feature items, before any owner-added custom
// links — collections are a step up from a custom link (they're real
// content, backed by their own index page) but still less "built-in" than
// Posts/Archive/Tags/About/RSS, so they sit between the two in nav order.
function collectionNavLinks(collections, placement) {
  return collections.filter((c) => c.nav?.[placement]).map((c) => navLink(`${c.base_path}/`, collectionTitle(c)));
}

function renderHeaderNav(nav, collections) {
  const items = FEATURE_ORDER.filter((key) => key === 'posts' || nav.features[key].enabled !== false)
    .filter((key) => nav.features[key].header)
    .map((key) => navLink(FEATURE_HREF[key], FEATURE_LABEL[key]));
  items.push(...collectionNavLinks(collections, 'header'));
  for (const link of nav.custom_links) {
    if (link.header) items.push(navLink(link.url, link.name));
  }
  return items.join('\n          ');
}

function renderFooterNav(nav, collections, { includeAdmin, feedback }) {
  const items = FEATURE_ORDER.filter((key) => key !== 'posts' && nav.features[key].enabled !== false && nav.features[key].footer)
    .map((key) => navLink(FEATURE_HREF[key], FEATURE_LABEL[key]));
  items.push(...collectionNavLinks(collections, 'footer'));
  for (const link of nav.custom_links) {
    if (link.footer) items.push(navLink(link.url, link.name));
  }
  if (feedback) items.push(navLink('/feedback/', 'Feedback'));
  if (includeAdmin) items.push('<a href="/admin/">Admin</a>');
  return items.join('\n          ');
}

/**
 * #101 — the site's own accent and header colours, as a <style> block after
 * the stylesheets, plus the browser toolbar colour. A site with no colours set
 * gets its page back untouched.
 */
function applySiteColours(html, settings) {
  const css = siteColourCss(settings);
  if (!css) return html;
  const { light, dark } = browserThemeColours(settings);
  return html
    .replace(
      /<meta name="theme-color" content="[^"]*" \/>/,
      `<meta name="theme-color" media="(prefers-color-scheme: light)" content="${light}" />\n` +
        `    <meta name="theme-color" media="(prefers-color-scheme: dark)" content="${dark}" />`
    )
    .replace('</head>', `  <style>\n${css}\n    </style>\n  </head>`);
}

export function applySiteBranding(html, settings) {
  const title = settings.site_title || DEFAULT_TITLE;
  let out = html.split(DEFAULT_TITLE).join(escapeHtml(title));

  // #15 — settings.site_icon_key is an R2 media key (admin/settings/index.html's
  // "Brand icon" field, same picker the editor's cover image uses), swapped
  // into the favicon <link>s, the apple-touch-icon (iOS/iPadOS home screen,
  // macOS "Add to Dock"), and the header's inline checkmark mark. The default
  // SVG icon plus its PNG fallback (for browsers without SVG favicon support)
  // collapse to a single <link> since there's no resized PNG variant of an
  // owner's arbitrary upload — same non-regressive fallback every other
  // settings-driven bit of branding here already uses when unset.
  // site.webmanifest (src/manifest.js) reads the same key for Android/Chrome
  // home-screen install icons — this only covers what's inlined into HTML.
  if (settings.site_icon_key) {
    const iconUrl = `/media/${settings.site_icon_key}`;
    out = out.replace(
      '<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml" sizes="any" />\n' +
        '    <link rel="icon" href="/assets/favicon-32x32.png" sizes="32x32" type="image/png" />',
      `<link rel="icon" href="${escapeHtml(iconUrl)}" />`
    );
    out = out.replace(
      '<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png" />',
      `<link rel="apple-touch-icon" href="${escapeHtml(iconUrl)}" />`
    );
    out = out.replace(
      /<svg viewBox="0 0 32 32" aria-hidden="true"[\s\S]*?<\/svg>/,
      `<img class="brand-mark" src="${escapeHtml(iconUrl)}" alt="" width="32" height="32">`
    );
  }

  out = applySiteColours(out, settings);

  // Regenerated from settings before the admin_url rewrite below, so a
  // freshly-emitted literal href="/admin/" still gets rewritten exactly as
  // it does today. 404.html's footer has no Admin link at all (unlike every
  // other public page) — includeAdmin is read off the *original* shell
  // markup being processed, not hardcoded per route, so that stays true.
  const nav = resolveNavConfig(settings);
  const collections = resolveCollections(settings);
  out = out.replace(
    /<nav class="site-nav" aria-label="Main">[\s\S]*?<\/nav>/,
    `<nav class="site-nav" aria-label="Main">\n          ${renderHeaderNav(nav, collections)}\n          <button class="theme-toggle" type="button" data-theme-toggle aria-label="Toggle theme"></button>\n        </nav>`
  );
  out = out.replace(/<nav aria-label="Footer">([\s\S]*?)<\/nav>/, (_match, inner) => {
    const includeAdmin = inner.includes('href="/admin/"');
    return `<nav aria-label="Footer">\n          ${renderFooterNav(nav, collections, { includeAdmin, feedback: isFeedbackEnabled(settings) })}\n        </nav>`;
  });

  if (settings.admin_url) {
    const adminOrigin = String(settings.admin_url).replace(/\/+$/, '');
    out = out.replace('href="/admin/"', `href="${escapeHtml(adminOrigin)}/admin/"`);
  }
  return out;
}

// Homepage only — the one page whose meta description/og:description and
// visible hero tagline are meant to mirror settings.site_description
// (src/feeds.js's channel <description> reads the same key). archive/
// tags/about keep their own fixed copy and must not be touched by this.
export function applyHomeMeta(html, settings) {
  const description = escapeHtml(settings.site_description || '');
  return html
    .replace(/<meta name="description" content="[^"]*"\s*\/>/, `<meta name="description" content="${description}" />`)
    .replace(/<meta property="og:description" content="[^"]*"\s*\/>/, `<meta property="og:description" content="${description}" />`)
    // The hero <p> under the homepage's <h1> — the one piece of visible page
    // *body* copy that's this same site description, not just its meta tags.
    .replace(/(<div class="hero">[\s\S]*?<p>)[\s\S]*?(<\/p>)/, `$1${description}$2`);
}

/**
 * #14 — og:image + twitter:card for link previews (WhatsApp, Slack,
 * LinkedIn, X, …), which mostly show no picture without them. Fills the
 * <!-- og-image --> placeholder every public page shell carries, in order:
 * the page's own cover (a post or collection item) as a large card; else
 * settings.social_image_key, the site-wide share image, also large; else
 * settings.site_icon_key as a small card; else nothing (the default
 * checkmark SVG isn't a useful preview). Must be absolute URLs, so `origin`
 * is the request's — cover and media URLs are site-relative /media/ paths.
 */
export function applyImageMeta(html, settings, origin, cover = null) {
  const tag = (attr, key, value) => `<meta ${attr}="${key}" content="${escapeHtml(value)}" />`;
  const tags = [];
  if (cover) {
    tags.push(tag('property', 'og:image', `${origin}${cover.url}`));
    if (cover.alt) tags.push(tag('property', 'og:image:alt', cover.alt));
    tags.push(tag('name', 'twitter:card', 'summary_large_image'));
  } else if (settings.social_image_key) {
    tags.push(tag('property', 'og:image', `${origin}/media/${settings.social_image_key}`));
    tags.push(tag('name', 'twitter:card', 'summary_large_image'));
  } else if (settings.site_icon_key) {
    tags.push(tag('property', 'og:image', `${origin}/media/${settings.site_icon_key}`));
    tags.push(tag('name', 'twitter:card', 'summary'));
  }
  return html.replace('<!-- og-image -->', tags.join('\n    '));
}
