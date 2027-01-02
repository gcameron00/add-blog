/**
 * Per-site colours (#101): an accent and a header bar colour, each with a light
 * and a dark value, from the settings below. Everything else — hover, tint and
 * border shades, and the text colour on the header — is worked out here.
 *
 * Shared by the Worker (src/site-template.js writes the <style> block,
 * src/validate.js refuses unreadable accents) and the admin settings page (its
 * preview), so what an owner sees there is what readers get. No DOM, no imports.
 *
 * Every value that reaches the CSS is either a constant in this file or a
 * string that matched HEX_RE, which is what makes writing it into a page safe.
 */

const HEX_RE = /^#[0-9a-f]{6}$/i;

/** WCAG AA for normal-size text. */
export const MIN_CONTRAST = 4.5;

/** What the site falls back to: styles.css's own light accent. */
export const DEFAULT_THEME_COLOUR = '#2563eb';

// `page` is --bg in styles.css. It is also --text-invert, the text colour on
// top of the accent, for the opposite reason: an accent that reads well on the
// page also carries page-coloured text well.
export const THEMES = {
  light: { page: '#ffffff', hoverTowards: '#000000' },
  dark: { page: '#0b1120', hoverTowards: '#ffffff' },
};

export const COLOUR_KEYS = ['accent_light', 'accent_dark', 'header_light', 'header_dark'];

/** A valid colour in lower case, or null for anything else, including unset. */
export function cleanColour(value) {
  return typeof value === 'string' && HEX_RE.test(value) ? value.toLowerCase() : null;
}

const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

function luminance(hex) {
  const [r, g, b] = channels(hex).map((value) => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio, 1 to 21. */
export function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** `amount` (0 to 1) of `other` mixed into `base`. */
function mix(base, other, amount) {
  const to = channels(other);
  return `#${channels(base)
    .map((c, i) => Math.round(c + (to[i] - c) * amount).toString(16).padStart(2, '0'))
    .join('')}`;
}

/** The strongest of `amounts` that keeps `text` readable on the result, else no mix at all. */
function readableMix(base, other, amounts, isReadable) {
  for (const amount of amounts) {
    const colour = mix(base, other, amount);
    if (isReadable(colour)) return colour;
  }
  return base;
}

/** How an accent measures against its theme's page background. */
export function accentContrast(theme, accent) {
  return contrast(accent, THEMES[theme].page);
}

/** The accent's related colours, as styles.css's own variables. */
export function accentPalette(theme, accent) {
  const { page, hoverTowards } = THEMES[theme];
  return {
    '--accent': accent,
    '--accent-hover': mix(accent, hoverTowards, 0.2),
    // Behind accent-coloured text (tags), so it must not eat into the contrast.
    '--accent-subtle': readableMix(page, accent, [0.12, 0.08, 0.04], (bg) => contrast(accent, bg) >= MIN_CONTRAST),
    '--accent-border': mix(page, accent, 0.3),
    '--accent-text': page,
  };
}

/** White or near-black, whichever reads better; the pure colour where a mid-tone needs it. */
function textOn(background) {
  const best = (options) => options.reduce((a, b) => (contrast(b, background) > contrast(a, background) ? b : a));
  const soft = best(['#ffffff', '#0f172a']);
  return contrast(soft, background) >= MIN_CONTRAST ? soft : best(['#ffffff', '#000000']);
}

/**
 * The header bar's own values for styles.css's variables. Set on .site-header
 * itself, so the title, menu, theme button and focus ring follow without any
 * rule of their own, and nothing outside the bar changes.
 */
export function headerPalette(header) {
  const text = textOn(header);
  const readable = (bg) => contrast(text, bg) >= MIN_CONTRAST;
  // Hover background. Towards the text colour is the usual look; on a mid-tone
  // that would cost readability, so go the other way, which only adds contrast.
  const away = luminance(text) > luminance(header) ? '#000000' : '#ffffff';
  const tint = mix(header, text, 0.15);
  return {
    '--text': text,
    '--text-muted': readableMix(text, header, [0.25, 0.15, 0.08], (colour) => contrast(colour, header) >= MIN_CONTRAST),
    '--bg-inset': readable(tint) ? tint : mix(header, away, 0.15),
    '--border': mix(header, text, 0.3),
    '--border-strong': mix(header, text, 0.6),
    // The focus ring and the default tick mark are drawn in the accent, which
    // could be the very colour of the bar.
    '--accent': text,
  };
}

const declarations = (palette) => Object.entries(palette).map(([name, value]) => `${name}:${value}`).join(';');

function themeRules(scope, theme, { accent, header }) {
  const rules = [];
  if (accent) rules.push(`${scope}{${declarations(accentPalette(theme, accent))}}`);
  if (header) {
    const palette = headerPalette(header);
    rules.push(
      `${scope} .site-header{${declarations(palette)};background:${header};border-bottom-color:${palette['--bg-inset']}}`,
      // Softened and full-strength text can come out alike on a mid-tone, so
      // the current page is underlined rather than told apart by colour.
      `${scope} .site-nav a[aria-current="page"]{text-decoration:underline;text-decoration-thickness:2px;text-underline-offset:.4em}`,
      // A site icon whose background matches the bar would lose its edges. Same
      // line as the theme button's border.
      `${scope} .site-header .brand-mark{box-shadow:0 0 0 1px var(--border)}`,
      // Sits over the bar when focused.
      `${scope} .skip-link:focus-visible{outline-color:${palette['--text']}}`
    );
  }
  return rules.join('\n');
}

/** The settings' valid colours by theme. Anything malformed counts as unset. */
function siteColours(settings) {
  const pick = (theme) => ({ accent: cleanColour(settings[`accent_${theme}`]), header: cleanColour(settings[`header_${theme}`]) });
  return { light: pick('light'), dark: pick('dark') };
}

/**
 * CSS to place after styles.css, or '' when no colour is set. Each theme needs
 * both cases styles.css has: the reader's explicit choice, and their system's
 * preference when they haven't made one. A theme without a colour gets no rule
 * at all, so it keeps today's look.
 */
export function siteColourCss(settings) {
  const colours = siteColours(settings);
  const out = [];
  for (const [theme, other] of [['light', 'dark'], ['dark', 'light']]) {
    if (!colours[theme].accent && !colours[theme].header) continue;
    out.push(
      themeRules(`:root[data-theme="${theme}"]`, theme, colours[theme]),
      `@media (prefers-color-scheme: ${theme}){\n${themeRules(`:root:not([data-theme="${other}"])`, theme, colours[theme])}\n}`
    );
  }
  return out.join('\n');
}

/** The browser's own toolbar colour per theme, or null when no colour is set. */
export function browserThemeColours(settings) {
  const { light, dark } = siteColours(settings);
  const pick = ({ header, accent }) => header || accent;
  if (!pick(light) && !pick(dark)) return null;
  return { light: pick(light) || DEFAULT_THEME_COLOUR, dark: pick(dark) || DEFAULT_THEME_COLOUR };
}
