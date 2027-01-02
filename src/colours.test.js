import { createExecutionContext, env, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  accentPalette, COLOUR_KEYS, contrast, headerPalette, MIN_CONTRAST, siteColourCss, THEMES,
} from '../assets/js/colours.js';
import worker from './index.js';

const HOST = 'blog.mysite.com';
const BIG_QUESTIONS = { accent_light: '#2a2f8f', accent_dark: '#a5abff', header_light: '#2a2f8f', header_dark: '#1b1f5e' };

// Every 0x33 step of red, green and blue, plus the greys where white and black
// text are closest to equal.
const STEPS = ['00', '33', '66', '99', 'cc', 'ff'];
const SWEEP = [
  ...STEPS.flatMap((r) => STEPS.flatMap((g) => STEPS.map((b) => `#${r}${g}${b}`))),
  '#747474', '#757575', '#767676', '#777777', '#787878',
];

async function setColours(colours) {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM settings WHERE key IN (${COLOUR_KEYS.map(() => '?').join(', ')})`).bind(...COLOUR_KEYS),
    ...Object.entries(colours).map(([key, value]) =>
      env.DB.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, '2027-01-02T00:00:00Z')`).bind(key, JSON.stringify(value))),
  ]);
}
// The feedback form only exists where its Queue and rate limiter are bound.
const siteEnv = { ...env, FEEDBACK_QUEUE: { send: async () => {} }, FEEDBACK_LIMIT: { limit: async () => ({ success: true }) } };
async function page(path) {
  if (path !== '/feedback/') return (await SELF.fetch(`https://${HOST}${path}`, { redirect: 'manual' })).text();
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://${HOST}${path}`), siteEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res.text();
}

describe('contrast', () => {
  it('matches the known WCAG figures', () => {
    expect(contrast('#ffffff', '#000000')).toBeCloseTo(21, 5);
    expect(contrast('#2a2f8f', '#ffffff')).toBeCloseTo(11.0, 1);
    expect(contrast('#a5abff', '#0b1120')).toBeCloseTo(8.8, 1);
    expect(contrast('#ffc933', '#ffffff')).toBeCloseTo(1.5, 1);
  });
});

describe('headerPalette', () => {
  it('keeps the title, menu, hover and focus ring readable on any colour', () => {
    for (const header of SWEEP) {
      const p = headerPalette(header);
      expect(contrast(p['--text'], header), `title on ${header}`).toBeGreaterThanOrEqual(MIN_CONTRAST);
      expect(contrast(p['--text-muted'], header), `menu on ${header}`).toBeGreaterThanOrEqual(MIN_CONTRAST);
      expect(contrast(p['--text'], p['--bg-inset']), `hover on ${header}`).toBeGreaterThanOrEqual(MIN_CONTRAST);
      expect(p['--accent'], `focus ring on ${header}`).toBe(p['--text']);
    }
  });
});

describe('accentPalette', () => {
  it('keeps links, tags and buttons readable for every accent that is accepted', () => {
    for (const theme of ['light', 'dark']) {
      const accepted = SWEEP.filter((c) => contrast(c, THEMES[theme].page) >= MIN_CONTRAST);
      expect(accepted.length).toBeGreaterThan(20);
      for (const accent of accepted) {
        const p = accentPalette(theme, accent);
        expect(contrast(accent, p['--accent-subtle']), `tag ${accent} ${theme}`).toBeGreaterThanOrEqual(MIN_CONTRAST);
        expect(contrast(p['--accent-hover'], THEMES[theme].page), `hover ${accent} ${theme}`).toBeGreaterThanOrEqual(MIN_CONTRAST);
        expect(contrast(p['--accent-text'], accent), `button ${accent} ${theme}`).toBeGreaterThanOrEqual(MIN_CONTRAST);
        expect(contrast(p['--accent-text'], p['--accent-hover']), `button hover ${accent} ${theme}`).toBeGreaterThanOrEqual(MIN_CONTRAST);
      }
    }
  });
});

describe('siteColourCss', () => {
  it('is empty when nothing is set', () => {
    expect(siteColourCss({})).toBe('');
    expect(siteColourCss({ accent_light: null, header_dark: '' })).toBe('');
  });

  it('covers both the explicit theme and the system preference', () => {
    const css = siteColourCss(BIG_QUESTIONS);
    for (const theme of ['light', 'dark']) {
      expect(css).toContain(`:root[data-theme="${theme}"]{--accent:${BIG_QUESTIONS[`accent_${theme}`]}`);
      expect(css).toContain(`@media (prefers-color-scheme: ${theme})`);
      expect(css).toContain(`background:${BIG_QUESTIONS[`header_${theme}`]}`);
    }
  });

  it('rings the site icon only where there is a header colour', () => {
    expect(siteColourCss({ header_light: '#2a2f8f' })).toContain(':root[data-theme="light"] .site-header .brand-mark{box-shadow:');
    expect(siteColourCss({ header_light: '#2a2f8f' })).not.toContain('[data-theme="dark"] .site-header');
    expect(siteColourCss({ accent_light: '#2a2f8f', accent_dark: '#a5abff' })).not.toContain('.brand-mark');
  });

  it('leaves a theme alone when only the other one has colours', () => {
    const css = siteColourCss({ accent_light: '#2a2f8f', header_light: '#2a2f8f' });
    expect(css).not.toContain('[data-theme="dark"]{');
    expect(css).not.toContain('[data-theme="dark"] ');
    expect(css).not.toContain('prefers-color-scheme: dark');
  });

  it('never writes a malformed stored value into the page', () => {
    const bad = ['red', '#fff', '#12345g', '#123456;}body{display:none', '</style><script>', 123456, ['#2a2f8f'], { a: 1 }];
    for (const value of bad) expect(siteColourCss({ accent_light: value, header_dark: value })).toBe('');
  });
});

describe('public pages', () => {
  const PATHS = ['/', '/archive/', '/tags/', '/about/', '/feedback/', '/posts/shipping-a-blog-on-cloudflare-workers', '/posts/no-such-post', '/no-such-page'];

  beforeEach(() => env.DB.prepare(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('feedback_enabled', 'true', '2027-01-02T00:00:00Z')`).run());
  afterEach(() => setColours({}));

  it('are unchanged without the settings', async () => {
    await setColours({});
    for (const path of PATHS) {
      const html = await page(path);
      expect(html, path).not.toContain('<style>');
      expect(html, path).toContain('<meta name="theme-color" content="#2563eb" />');
    }
  });

  it('carry the colours after the stylesheet, on every page type', async () => {
    const collections = [{ type: 'project', label: 'Project', label_plural: 'Projects', base_path: '/portfolio', layout: 'grid', fields: [] }];
    await env.DB.prepare(`UPDATE settings SET value = ? WHERE key = 'collections'`).bind(JSON.stringify(collections)).run();
    await env.DB.prepare(`UPDATE posts SET post_type = 'project' WHERE slug = 'designing-an-mcp-surface-for-content-editing'`).run();
    await setColours(BIG_QUESTIONS);

    for (const path of [...PATHS, '/portfolio/', '/portfolio/designing-an-mcp-surface-for-content-editing']) {
      const html = await page(path);
      const style = html.indexOf('<style>');
      expect(style, path).toBeGreaterThan(html.indexOf('/assets/css/styles.css'));
      expect(style, path).toBeLessThan(html.indexOf('</head>'));
      expect(html, path).toContain('--accent:#2a2f8f');
      expect(html, path).toContain('<meta name="theme-color" media="(prefers-color-scheme: light)" content="#2a2f8f" />');
      expect(html, path).toContain('<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#1b1f5e" />');
    }
  });

  it('set the web app manifest colour, header first, then accent', async () => {
    const manifest = async () => JSON.parse(await page('/site.webmanifest')).theme_color;
    expect(await manifest()).toBe('#2563eb');
    await setColours({ accent_light: '#0f5f5c' });
    expect(await manifest()).toBe('#0f5f5c');
    await setColours({ accent_light: '#0f5f5c', header_light: '#2a2f8f' });
    expect(await manifest()).toBe('#2a2f8f');
  });
});
