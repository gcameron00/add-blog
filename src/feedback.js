/**
 * Reader feedback (#73) — `/feedback/`, a plain HTML form that works without
 * JavaScript. Off unless the site's `feedback_enabled` setting is on, checked
 * here on every request, so a link on a cached page can outlive the setting
 * but never the form.
 *
 * A message goes through a Queue to the separate, private add-blog-feedback
 * Worker, whose README ("The message") owns the format. Nothing about the
 * reader is sent or stored: no IP address, no browser details. This site keeps
 * only a fingerprint of each message, for 24 hours (migrations/0011).
 *
 * Spam protection, cheapest first: same-site check, body size cap, honeypot,
 * a per-IP rate limit (the FEEDBACK_LIMIT binding), then the repeat check and
 * the daily cap in D1.
 */

import { escapeHtml } from '../assets/js/markdown.js';
import { getSettings } from './db.js';
import { applySiteBranding, isFeedbackEnabled } from './site-template.js';
import { isCrossSite } from './views.js';

export const FEEDBACK_TYPES = [
  ['wrong', 'Something’s wrong or out of date'],
  ['suggestion', 'A suggestion'],
  ['unclear', 'Something’s unclear'],
  ['other', 'Something else'],
];
export const MAX_TEXT = 2000;
export const DAILY_CAP = 50;

// 2,000 four-byte characters, percent-encoded, plus the other fields.
const MAX_BODY_BYTES = 32 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const LANG_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

// Hidden from people, tempting to a bot that fills in every field.
const HONEYPOT = 'website';

const UNAVAILABLE = 'Your feedback couldn’t be sent. Please try again later.';

/**
 * The page the reader came from, as a path on this site, or null. Query string
 * and fragment are dropped: they can hold search terms. Parsed as a URL first,
 * because browsers read `/\evil.com` and `/<tab>/evil.com` as another site, and
 * the result becomes a link on the thank-you page.
 */
export function cleanPage(value, origin) {
  if (typeof value !== 'string' || !value.startsWith('/')) return null;
  let url;
  try {
    url = new URL(value, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin || url.pathname.startsWith('//') || url.pathname.length > 500) return null;
  return url.pathname;
}

/** The browser's first preferred language, as a hint for translating the message. */
function languageOf(request) {
  const first = (request.headers.get('Accept-Language') || '').split(',')[0].split(';')[0].trim();
  return LANG_RE.test(first) ? first : null;
}

/** The form's fields, or null for anything oversized or not a normal form post. */
async function readForm(request) {
  const type = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded' || !request.body) return null;
  if (Number(request.headers.get('Content-Length')) > MAX_BODY_BYTES) return null;

  const decoder = new TextDecoder();
  let size = 0;
  let body = '';
  for await (const chunk of request.body) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return null;
    body += decoder.decode(chunk, { stream: true });
  }
  return new URLSearchParams(body + decoder.decode());
}

/** Same words, whatever the spacing or capitals, give the same fingerprint. */
async function fingerprintOf(text) {
  const normalised = text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalised));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function deleteExpired(db, now) {
  return db.prepare(`DELETE FROM feedback_recent WHERE sent_at <= ?`).bind(new Date(now - DAY_MS).toISOString());
}

/** Drops fingerprints older than 24 hours. Also run by cron, for a site that gets no more feedback. */
export async function purgeFeedbackRecent(env, now = Date.now()) {
  if (env.DB) await deleteExpired(env.DB, now).run();
}

/**
 * Claims a place for this message: 'ok', 'repeat', or 'full' once the blog has
 * had DAILY_CAP in the last 24 hours. One conditional insert, so simultaneous
 * posts can't both pass.
 */
async function claim(db, fingerprint, now) {
  const [, inserted] = await db.batch([
    deleteExpired(db, now),
    db
      .prepare(`
        INSERT INTO feedback_recent (fingerprint, sent_at)
        SELECT ?1, ?2 WHERE (SELECT count(*) FROM feedback_recent) < ?3
        ON CONFLICT (fingerprint) DO NOTHING
      `)
      .bind(fingerprint, new Date(now).toISOString(), DAILY_CAP),
  ]);
  if (inserted.meta.changes > 0) return 'ok';
  const existing = await db.prepare(`SELECT 1 FROM feedback_recent WHERE fingerprint = ?`).bind(fingerprint).first();
  return existing ? 'repeat' : 'full';
}

// Why a message went nowhere, for the Workers log. Never its words.
function logRefused(reason) {
  console.log(JSON.stringify({ event: 'feedback_refused', reason }));
}

/** Checks and sends one message: { sent: true }, or { error, status }. */
async function send(request, url, env, form, page) {
  const type = form.get('type');
  if (!FEEDBACK_TYPES.some(([id]) => id === type)) return { error: 'Choose what your feedback is about.', status: 400 };
  // Browsers submit line breaks as CRLF; count and send them as one character.
  const text = (form.get('text') || '').replace(/\r\n?/g, '\n').trim();
  if (!text) return { error: 'Write your feedback first.', status: 400 };
  if ([...text].length > MAX_TEXT) {
    return { error: `Feedback can be up to ${MAX_TEXT} characters. Please shorten it a little.`, status: 400 };
  }

  let fingerprint = null;
  try {
    const { success } = await env.FEEDBACK_LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' });
    if (!success) {
      logRefused('rate_limited');
      return { error: 'That’s a lot of feedback at once. Please wait a minute and try again.', status: 429 };
    }

    const now = Date.now();
    const candidate = await fingerprintOf(text);
    const outcome = await claim(env.DB, candidate, now);
    if (outcome !== 'ok') logRefused(outcome);
    // Already on its way: a double click or a reload, as far as the reader knows.
    if (outcome === 'repeat') return { sent: true };
    if (outcome === 'full') {
      return { error: 'This site has had a lot of feedback today. Please try again tomorrow.', status: 429 };
    }
    fingerprint = candidate;

    await env.FEEDBACK_QUEUE.send({
      v: 1,
      id: crypto.randomUUID(),
      // From this Worker's own config. A preview has no PUBLIC_HOST.
      site: env.PUBLIC_HOST || url.hostname,
      type,
      text,
      page,
      lang: languageOf(request),
      submitted_at: new Date(now).toISOString(),
    });
    return { sent: true };
  } catch (err) {
    console.error(JSON.stringify({ event: 'feedback_send_failed', message: String(err?.message || err).slice(0, 200) }));
    // Give the place back, or trying again would look like a repeat.
    if (fingerprint) {
      await env.DB.prepare(`DELETE FROM feedback_recent WHERE fingerprint = ?`).bind(fingerprint).run().catch(() => {});
    }
    return { error: UNAVAILABLE, status: 503 };
  }
}

function renderForm({ page, type = '', text = '', error = '' }) {
  const options = FEEDBACK_TYPES.map(([id, label]) => `
              <label class="feedback-form__option"><input type="radio" name="type" value="${id}" required${id === type ? ' checked' : ''}> ${label}</label>`).join('');
  return `
          <h1>Send feedback</h1>
          <p>Spotted a mistake, or have an idea? It goes privately to the people who run this site.</p>
          ${error ? `<p class="feedback-form__error" role="alert">${escapeHtml(error)}</p>` : ''}
          <form class="feedback-form" method="post" action="/feedback/">
            ${page ? `<input type="hidden" name="page" value="${escapeHtml(page)}">
            <p class="small muted">About the page <code>${escapeHtml(page)}</code></p>` : ''}
            <fieldset>
              <legend>What is it about?</legend>${options}
            </fieldset>
            <div>
              <label for="feedback-text">Your feedback</label>
              <textarea id="feedback-text" name="text" rows="7" maxlength="${MAX_TEXT}" required aria-describedby="feedback-privacy">
${escapeHtml(text)}</textarea>
            </div>
            <div class="visually-hidden" aria-hidden="true">
              <label for="feedback-website">Leave this empty</label>
              <input type="text" id="feedback-website" name="${HONEYPOT}" tabindex="-1" autocomplete="off">
            </div>
            <p class="small muted" id="feedback-privacy">It’s anonymous, so we can’t reply. Please leave out names, email addresses and phone numbers. We receive your words, the page you came from and your browser’s language, and delete them within 6 months.</p>
            <button class="btn btn--primary" type="submit">Send feedback</button>
          </form>`;
}

function renderSent(page) {
  return `
          <h1>Thank you</h1>
          <p>Your feedback is on its way.</p>
          <p><a href="${escapeHtml(page || '/')}">${page ? '← Back to the page' : '← Home'}</a></p>`;
}

async function respond(url, env, settings, content, status = 200) {
  // A plain GET for the shell: the reader's request may be a POST, or carry
  // conditional headers that would turn it into an empty 304.
  const shell = await env.ASSETS.fetch(new Request(new URL('/feedback/', url)));
  const html = applySiteBranding(await shell.text(), settings)
    // A function, so `$` in the reader's words isn't a replacement pattern.
    .replace(/<!-- feedback:start -->[\s\S]*?<!-- feedback:end -->/, () => content);
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'no-store' },
  });
}

function plain(body, status, headers = {}) {
  return new Response(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

/** GET and POST /feedback/. Returns null for any other path. */
export async function handleFeedback(request, url, env, admin) {
  if (url.pathname !== '/feedback/' && url.pathname !== '/feedback') return null;
  if (admin || !env.DB || !env.FEEDBACK_QUEUE || !env.FEEDBACK_LIMIT) return plain('Not found', 404);
  const settings = await getSettings(env.DB);
  if (!isFeedbackEnabled(settings)) return plain('Not found', 404);

  if (request.method === 'GET' || request.method === 'HEAD') {
    const page = cleanPage(url.searchParams.get('page'), url.origin);
    const sent = url.searchParams.get('sent') === '1';
    return respond(url, env, settings, sent ? renderSent(page) : renderForm({ page }));
  }
  if (request.method !== 'POST') return plain('Method not allowed', 405, { Allow: 'GET, HEAD, POST' });

  if (isCrossSite(request, url)) {
    logRefused('cross_site');
    return plain('Forbidden', 403);
  }
  const form = await readForm(request);
  if (!form) {
    logRefused('bad_body');
    return respond(url, env, settings, renderForm({ page: null, error: UNAVAILABLE }), 400);
  }

  const page = cleanPage(form.get('page'), url.origin);
  let result;
  if (form.get(HONEYPOT)) {
    // Looks like success, so a bot has nothing to learn from.
    logRefused('honeypot');
    result = { sent: true };
  } else {
    result = await send(request, url, env, form, page);
  }
  if (result.error) {
    const content = renderForm({ page, type: form.get('type') || '', text: form.get('text') || '', error: result.error });
    return respond(url, env, settings, content, result.status);
  }
  // Redirect, so reloading the thank-you page doesn't send the form again.
  return plain(null, 303, { Location: `/feedback/?sent=1${page ? `&page=${encodeURIComponent(page)}` : ''}` });
}
