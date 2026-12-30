/**
 * Reader feedback (#73): the form, what it refuses, and what reaches the Queue.
 * Calls the Worker directly so each test can supply its own Queue and limiter.
 */
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import worker from './index.js';
import { cleanPage, DAILY_CAP, MAX_TEXT, purgeFeedbackRecent } from './feedback.js';
import { validateCollections } from './validate.js';

const HOST = 'blog.mysite.com';
const ORIGIN = `https://${HOST}`;
const SLUG = 'shipping-a-blog-on-cloudflare-workers';

let sent;
let limitKeys;
let siteEnv;

beforeEach(async () => {
  sent = [];
  limitKeys = [];
  siteEnv = {
    ...env,
    PUBLIC_HOST: 'configured.example',
    FEEDBACK_QUEUE: { send: async (message) => { sent.push(message); } },
    FEEDBACK_LIMIT: { limit: async ({ key }) => { limitKeys.push(key); return { success: true }; } },
  };
  await env.DB.prepare(`DELETE FROM feedback_recent`).run();
  await setFeedback(true);
});

async function setFeedback(value) {
  await env.DB
    .prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('feedback_enabled', ?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .bind(JSON.stringify(value), new Date().toISOString())
    .run();
}

async function call(path, init = {}, { host = HOST, customEnv = siteEnv } = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://${host}${path}`, { redirect: 'manual', ...init }), customEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

function post(fields = {}, { headers = {}, ...opts } = {}) {
  return call('/feedback/', {
    method: 'POST',
    headers: { Origin: ORIGIN, 'CF-Connecting-IP': '203.0.113.7', ...headers },
    body: new URLSearchParams({ type: 'wrong', text: 'The lake path is closed.', ...fields }),
  }, opts);
}

const recentRows = async () => (await env.DB.prepare(`SELECT * FROM feedback_recent`).all()).results;

describe('feedback turned off', () => {
  for (const value of [false, 'true', 1, null]) {
    it(`404s the form and the post when the setting is ${JSON.stringify(value)}`, async () => {
      await setFeedback(value);
      for (const res of [await call('/feedback/'), await call('/feedback'), await post()]) {
        expect(res.status).toBe(404);
        expect(res.headers.get('Cache-Control')).toBe('no-store');
      }
      expect(sent).toEqual([]);
    });
  }

  it('404s when the setting has never been saved, and links to it nowhere', async () => {
    await env.DB.prepare(`DELETE FROM settings WHERE key = 'feedback_enabled'`).run();
    expect((await call('/feedback/')).status).toBe(404);
    for (const path of ['/', '/about/', '/archive/', `/posts/${SLUG}`]) {
      expect(await (await call(path)).text()).not.toContain('/feedback/');
    }
  });

  it('404s without the Queue or the rate limiter bound', async () => {
    for (const missing of ['FEEDBACK_QUEUE', 'FEEDBACK_LIMIT']) {
      const customEnv = { ...siteEnv, [missing]: undefined };
      expect((await call('/feedback/', {}, { customEnv })).status).toBe(404);
      expect((await post({}, { customEnv })).status).toBe(404);
    }
  });

  it('404s on the admin host even when on', async () => {
    expect((await call('/feedback/', {}, { host: 'blog-admin.mysite.com' })).status).toBe(404);
  });
});

describe('refused posts', () => {
  it('rejects another site’s form', async () => {
    for (const headers of [{ Origin: 'https://evil.example' }, { Origin: 'null' }]) {
      expect((await post({}, { headers })).status).toBe(403);
    }
    expect(sent).toEqual([]);
  });

  it('rejects a body that is too big or not a form', async () => {
    expect((await post({ text: 'x'.repeat(40_000) })).status).toBe(400);
    const json = await call('/feedback/', {
      method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: '{"type":"wrong","text":"hi"}',
    });
    expect(json.status).toBe(400);
    expect(sent).toEqual([]);
  });

  it('pretends to accept a filled-in honeypot, and sends nothing', async () => {
    const res = await post({ website: 'https://spam.example' });
    expect(res.status).toBe(303);
    expect(sent).toEqual([]);
    expect(await recentRows()).toEqual([]);
  });

  it('asks again for a missing type or text, keeping what was written', async () => {
    const noType = await post({ type: 'nonsense', text: 'Keep <b>me</b> & $1' });
    expect(noType.status).toBe(400);
    expect(await noType.text()).toContain('Keep &lt;b&gt;me&lt;/b&gt; &amp; $1</textarea>');
    expect((await post({ text: ' \n ' })).status).toBe(400);
    expect(sent).toEqual([]);
  });

  it('counts characters, not bytes, and a line break as one', async () => {
    expect((await post({ text: 'x'.repeat(MAX_TEXT + 1) })).status).toBe(400);
    expect((await post({ text: '🏔'.repeat(MAX_TEXT) })).status).toBe(303);
    expect((await post({ text: `${'a\r\n'.repeat(MAX_TEXT / 2 - 1)}bc` })).status).toBe(303);
    expect(sent).toHaveLength(2);
  });

  it('limits by IP address, without storing or sending it', async () => {
    const res = await post({}, { customEnv: { ...siteEnv, FEEDBACK_LIMIT: { limit: async ({ key }) => { limitKeys.push(key); return { success: false }; } } } });
    expect(res.status).toBe(429);
    expect(limitKeys).toEqual(['203.0.113.7']);
    expect(sent).toEqual([]);
    await post();
    expect(JSON.stringify([sent, await recentRows()])).not.toContain('203.0.113.7');
  });

  it('sends a repeat only once', async () => {
    expect((await post()).status).toBe(303);
    expect((await post({ text: '  the LAKE path\r\nis closed. ' })).status).toBe(303);
    expect(sent).toHaveLength(1);
  });

  it('stops at the daily cap, then accepts again as rows expire', async () => {
    const insert = env.DB.prepare(`INSERT INTO feedback_recent (fingerprint, sent_at) VALUES (?, ?)`);
    const now = Date.now();
    await env.DB.batch(Array.from({ length: DAILY_CAP }, (_, i) => insert.bind(`f${i}`, new Date(now - 60_000).toISOString())));
    expect((await post()).status).toBe(429);
    await env.DB.prepare(`UPDATE feedback_recent SET sent_at = ? WHERE fingerprint = 'f0'`).bind(new Date(now - 86_400_001).toISOString()).run();
    expect((await post()).status).toBe(303);
    expect(sent).toHaveLength(1);
  });

  it('says so when the Queue fails, keeps the words, and lets the reader try again', async () => {
    const customEnv = { ...siteEnv, FEEDBACK_QUEUE: { send: async () => { throw new Error('down'); } } };
    const res = await post({}, { customEnv });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('The lake path is closed.</textarea>');
    expect((await post()).status).toBe(303);
    expect(sent).toHaveLength(1);
  });

  it('answers other methods with 405', async () => {
    expect((await call('/feedback/', { method: 'DELETE' })).status).toBe(405);
  });
});

describe('an accepted message', () => {
  it('sends exactly the agreed fields, with the site from config', async () => {
    const res = await post({ page: `/posts/${SLUG}?q=secret#x` }, { headers: { 'Accept-Language': 'de-CH,de;q=0.9', 'User-Agent': 'SomeBrowser' } });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe(`/feedback/?sent=1&page=${encodeURIComponent(`/posts/${SLUG}`)}`);
    expect(sent).toEqual([{
      v: 1,
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      site: 'configured.example',
      type: 'wrong',
      text: 'The lake path is closed.',
      page: `/posts/${SLUG}`,
      lang: 'de-CH',
      submitted_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
    }]);
  });

  it('keeps only a fingerprint, deleted after 24 hours', async () => {
    await post();
    const rows = await recentRows();
    expect(rows).toEqual([{ fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/), sent_at: expect.any(String) }]);
    await purgeFeedbackRecent(env, Date.now() + 86_000_000);
    expect(await recentRows()).toHaveLength(1);
    await purgeFeedbackRecent(env, Date.now() + 86_500_000);
    expect(await recentRows()).toEqual([]);
  });
});

describe('the pages', () => {
  it('serves an uncached, unindexed form without needing JavaScript', async () => {
    const res = await call(`/feedback/?page=/posts/${SLUG}`, { headers: { 'If-None-Match': '*' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const html = await res.text();
    expect(html).toContain('content="noindex"');
    expect(html).toContain('<form class="feedback-form" method="post" action="/feedback/">');
    expect(html).toContain(`name="page" value="/posts/${SLUG}"`);
    expect(html).toContain('within 6 months');
  });

  it('is linked from the footer and from a post, naming the post', async () => {
    expect(await (await call('/')).text()).toContain('<a href="/feedback/">Feedback</a>');
    expect(await (await call(`/posts/${SLUG}`)).text()).toContain(`href="/feedback/?page=${encodeURIComponent(`/posts/${SLUG}`)}"`);
  });

  it('never links the thank-you page to another site', async () => {
    for (const page of ['https://evil.example/', '//evil.example', '/\\evil.example', '/\t/evil.example', '/.//evil.example', 'javascript:alert(1)']) {
      const html = await (await call(`/feedback/?sent=1&page=${encodeURIComponent(page)}`)).text();
      expect(html).toContain('Thank you');
      expect(html).not.toContain('evil.example');
      expect(html).not.toContain('javascript:');
    }
  });

  it('cleans a page path', () => {
    expect(cleanPage('/portfolio/x?a=1#b', ORIGIN)).toBe('/portfolio/x');
    expect(cleanPage(`/${'a'.repeat(500)}`, ORIGIN)).toBeNull();
    expect(cleanPage(null, ORIGIN)).toBeNull();
  });
});

it('reserves /feedback, so no collection can take it', () => {
  expect(() => validateCollections([{ type: 'x', label: 'X', label_plural: 'Xs', base_path: '/feedback', fields: [], nav: {} }]))
    .toThrow(/reserved path/);
});
