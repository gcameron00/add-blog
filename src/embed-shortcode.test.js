import { describe, expect, it } from 'vitest';
import { embedFrameSrcOrigins, embedImgSrcOrigins, embedShortcodeReference, embedSrcWithTheme, renderMarkdown, toPlainText } from '../assets/js/markdown.js';

describe('embed shortcodes', () => {
  it('renders {{apple-music: <url>}} as a sandboxed embed iframe', () => {
    const html = renderMarkdown('{{apple-music: https://music.apple.com/us/album/some-album/1440921045}}');
    expect(html).toContain('<iframe');
    expect(html).toContain('src="https://embed.music.apple.com/us/album/some-album/1440921045"');
    expect(html).toContain('sandbox=');
  });

  it('also rewrites an open.music.apple.com share link', () => {
    const html = renderMarkdown('{{apple-music: https://open.music.apple.com/us/album/x/1}}');
    expect(html).toContain('src="https://embed.music.apple.com/us/album/x/1"');
  });

  it('tolerates loose spacing inside the braces', () => {
    const html = renderMarkdown('{{ apple-music :   https://music.apple.com/us/album/x/1  }}');
    expect(html).toContain('src="https://embed.music.apple.com/us/album/x/1"');
  });

  it('leaves an unknown provider as plain escaped text, like today', () => {
    const html = renderMarkdown('{{spotify: https://open.spotify.com/album/123}}');
    expect(html).not.toContain('<iframe');
    expect(html).toContain('{{spotify: https://open.spotify.com/album/123}}');
  });

  it('leaves a known provider with a non-matching URL as plain text', () => {
    const html = renderMarkdown('{{apple-music: https://evil.example.com/}}');
    expect(html).not.toContain('<iframe');
  });

  it('rejects a URL that would break out of the src attribute', () => {
    const html = renderMarkdown('{{apple-music: https://music.apple.com/x"><script>alert(1)</script>}}');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('<script>');
  });

  it('does not treat an inline mid-paragraph token as a shortcode', () => {
    const html = renderMarkdown('See {{apple-music: https://music.apple.com/us/album/x/1}} in the body.');
    expect(html).not.toContain('<iframe');
  });

  it('leaves raw HTML untouched, escaped, exactly as before', () => {
    const html = renderMarkdown('<iframe src="https://embed.music.apple.com/x"></iframe>');
    expect(html).toContain('&lt;iframe');
    expect(html).not.toContain('<iframe src="https://embed.music.apple.com/x">');
  });

  it('exposes a reference string covering every registered provider', () => {
    const ref = embedShortcodeReference();
    expect(ref).toContain('{{apple-music: <url>}}');
    expect(ref).toContain('music.apple.com');
  });

  it("advertises apple-music's single-track ?i= links and automatic theming", () => {
    const ref = embedShortcodeReference();
    expect(ref).toContain('?i=<trackId>');
    expect(ref).toContain('/song/');
    expect(ref).toMatch(/theme is handled automatically/i);
    expect(ref).toContain('do not add theme=');
  });

  it('formats a provider without notes exactly as before', () => {
    const ref = embedShortcodeReference({ demo: { example: 'https://example.com/x' } });
    expect(ref).toBe('{{demo: <url>}} (e.g. {{demo: https://example.com/x}})');
  });

  it('appends notes after the example, and joins providers with "; "', () => {
    const ref = embedShortcodeReference({
      a: { example: 'https://a.example/1', notes: 'note a' },
      b: { example: 'https://b.example/2' },
    });
    expect(ref).toBe('{{a: <url>}} (e.g. {{a: https://a.example/1}}) — note a; {{b: <url>}} (e.g. {{b: https://b.example/2}})');
  });

  it('sizes an album embed at 450px', () => {
    const html = renderMarkdown('{{apple-music: https://music.apple.com/us/album/some-album/1440921045}}');
    expect(html).toContain('height="450"');
  });

  it('sizes a single-track (?i=) embed at 175px, keeping the query string', () => {
    const html = renderMarkdown('{{apple-music: https://music.apple.com/ch/album/prayer-in-c-robin-schulz-radio-edit/907493575?i=907493609&l=en-GB}}');
    expect(html).toContain('height="175"');
    expect(html).toContain('src="https://embed.music.apple.com/ch/album/prayer-in-c-robin-schulz-radio-edit/907493575?i=907493609&amp;l=en-GB"');
  });

  it('sizes a /song/ embed at 175px', () => {
    const html = renderMarkdown('{{apple-music: https://music.apple.com/us/song/some-song/907493609}}');
    expect(html).toContain('height="175"');
  });

  it('marks the Apple Music iframe as themable via its theme parameter', () => {
    const html = renderMarkdown('{{apple-music: https://music.apple.com/us/album/x/1}}');
    expect(html).toContain('data-embed-theme-param="theme"');
  });
});

describe('embedSrcWithTheme', () => {
  it('adds the theme parameter', () => {
    expect(embedSrcWithTheme('https://embed.music.apple.com/us/album/x/1', 'theme', 'dark'))
      .toBe('https://embed.music.apple.com/us/album/x/1?theme=dark');
  });

  it('replaces an existing theme and preserves other parameters', () => {
    expect(embedSrcWithTheme('https://embed.music.apple.com/ch/album/x/1?i=2&l=en-GB&theme=light', 'theme', 'dark'))
      .toBe('https://embed.music.apple.com/ch/album/x/1?i=2&l=en-GB&theme=dark');
  });

  it('returns null when the theme already matches, so the iframe is not reloaded', () => {
    expect(embedSrcWithTheme('https://embed.music.apple.com/us/album/x/1?theme=dark', 'theme', 'dark')).toBeNull();
  });

  it('returns null for an unparseable src', () => {
    expect(embedSrcWithTheme('not a url', 'theme', 'dark')).toBeNull();
  });
});

describe('gpx shortcode', () => {
  const PATH = '/media/2026/09/0123456789abcdef-ride.gpx';

  it('renders a placeholder with the defaults when no options are given', () => {
    const html = renderMarkdown(`{{gpx: ${PATH}}}`);
    expect(html).toContain('<figure class="track-map"');
    expect(html).toContain(`data-track-src="${PATH}"`);
    expect(html).toContain('data-publisher="auto"');
    expect(html).toContain('data-style=""');
    expect(html).toContain('data-trim="200"');
  });

  it('marks the placeholder only for download=yes', () => {
    expect(renderMarkdown(`{{gpx: ${PATH} | download=yes}}`)).toContain('data-trim="200" data-download="yes">');
    expect(renderMarkdown(`{{gpx: ${PATH} | download=no}}`)).toBe(renderMarkdown(`{{gpx: ${PATH}}}`));
  });

  it('parses options in any order, case-insensitively, with loose spacing', () => {
    const html = renderMarkdown(`{{gpx: ${PATH} |TRIM=100|  style = Winter | publisher=swisstopo }}`);
    expect(html).toContain('data-publisher="swisstopo"');
    expect(html).toContain('data-style="winter"');
    expect(html).toContain('data-trim="100"');
  });

  it('keeps an unknown style for the server to fall back from', () => {
    expect(renderMarkdown(`{{gpx: ${PATH} | style=sepia}}`)).toContain('data-style="sepia"');
  });

  it.each([
    ['an unknown publisher', `{{gpx: ${PATH} | publisher=google}}`],
    ['an unknown option', `{{gpx: ${PATH} | colour=red}}`],
    ['a trim over the maximum', `{{gpx: ${PATH} | trim=5000}}`],
    ['a non-numeric trim', `{{gpx: ${PATH} | trim=-5}}`],
    ['a bad download value', `{{gpx: ${PATH} | download=maybe}}`],
    ['a repeated option', `{{gpx: ${PATH} | trim=0 | trim=1}}`],
    ['an option with no value', `{{gpx: ${PATH} | trim}}`],
    ['an off-site URL', '{{gpx: https://example.com/ride.gpx}}'],
    ['a path outside /media/', '{{gpx: /admin/ride.gpx}}'],
    ['a parent-directory segment', '{{gpx: /media/../ride.gpx}}'],
    ['a non-GPX file', '{{gpx: /media/2026/09/photo.png}}'],
    ['an attribute breakout', '{{gpx: /media/x".gpx}}'],
  ])('leaves %s as plain text', (_, line) => {
    const html = renderMarkdown(line);
    expect(html).not.toContain('<figure');
    expect(html).toMatch(/^<p>/);
  });

  it('is listed, with its options, in the MCP reference', () => {
    const ref = embedShortcodeReference();
    expect(ref).toContain('{{gpx: <path>}}');
    expect(ref).toContain('publisher=auto|swisstopo|opentopomap');
    expect(ref).toContain('trim=');
    expect(ref).toContain('download=yes|no');
  });

  it('does not add an iframe origin', () => {
    expect(embedFrameSrcOrigins()).toEqual(['https://embed.music.apple.com']);
  });
});

describe('setlist shortcode', () => {
  const URL = 'https://www.setlist.fm/setlist/nile-rodgers-and-chic/2026/event-halle-basel-switzerland-5b7c17e4.html';

  it("renders setlist.fm's setlist image, linked to the setlist page", () => {
    const html = renderMarkdown(`{{setlist: ${URL}}}`);
    expect(html).toContain('<figure class="setlist-embed">');
    expect(html).toContain(`<a href="${URL}" rel="noopener noreferrer">`);
    expect(html).toContain('src="https://www.setlist.fm/widgets/setlist-image-v1?id=5b7c17e4"');
    expect(html).toContain('alt="Setlist: nile rodgers and chic, event halle basel switzerland, 2026"');
    expect(html).not.toContain('<iframe');
  });

  it('accepts a link without www. or with a query string, linking to the clean page URL', () => {
    const html = renderMarkdown(`{{setlist: ${URL.replace('www.', '')}?utm_source=x}}`);
    expect(html).toContain(`<a href="${URL}"`);
    expect(html).toContain('id=5b7c17e4"');
  });

  it.each([
    ['another site', '{{setlist: https://example.com/setlist/a/2026/b-5b7c17e4.html}}'],
    ['plain http', `{{setlist: ${URL.replace('https', 'http')}}}`],
    ['an artist page', '{{setlist: https://www.setlist.fm/setlists/nile-rodgers-and-chic-7bc85ec8.html}}'],
    ['an attribute breakout', '{{setlist: https://www.setlist.fm/setlist/a/2026/b-5b7c17e4.html?"><script>}}'],
  ])('leaves %s as plain text', (_, line) => {
    const html = renderMarkdown(line);
    expect(html).not.toContain('<img');
    expect(html).toMatch(/^<p>/);
  });

  it('is listed in the MCP reference', () => {
    expect(embedShortcodeReference()).toContain('{{setlist: <url>}}');
  });

  it('adds setlist.fm as an image origin, not an iframe origin', () => {
    expect(embedImgSrcOrigins()).toEqual(['https://www.setlist.fm']);
    expect(embedFrameSrcOrigins()).toEqual(['https://embed.music.apple.com']);
  });
});

describe('shortcodes in plain text', () => {
  const EMBED = '{{gpx: /media/2026/09/0123456789abcdef-ride.gpx | trim=0}}';

  it('are dropped exactly where renderMarkdown renders an embed', () => {
    for (const source of [
      `Before\n\n${EMBED}\n\nAfter`,
      `Before\r\n\r\n${EMBED}\r\nAfter`,
      `## Before\n${EMBED}\n${EMBED}\nAfter`,
      `Before\n\n> ${EMBED}\n\nAfter`,
    ]) {
      expect(renderMarkdown(source)).toContain('<figure');
      expect(toPlainText(source)).toBe('Before After');
    }
  });

  it('stay where readers see them as text', () => {
    for (const source of [`Before\n${EMBED}`, `See ${EMBED}`, '{{gpx: nope}}', '{{unknown: x}}']) {
      expect(renderMarkdown(source)).not.toContain('<figure');
      expect(toPlainText(source)).toContain('{{');
    }
  });
});
