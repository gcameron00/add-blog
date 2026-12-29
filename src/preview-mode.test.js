/**
 * PREVIEW_MODE (src/index.js): one hostname serving both the public site and
 * the admin, for Cloudflare Previews. Calls the Worker directly so each test
 * can supply its own env. Negative cases first, as in index.test.js.
 */
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import worker from './index.js';
import { generateAccessKeyPair, jwksFor, signAccessToken } from './test-jwt.js';

const HOST = 'pr-1-blogtest-blog.example.workers.dev';
const DEFAULT_ADMIN_HOST = 'blog-admin.mysite.com';
const TEAM = 'preview-team.cloudflareaccess.example';
const ACCESS = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: 'preview-aud' };
const PREVIEW = { ...env, PREVIEW_MODE: 'on' };
const ADMIN_PATHS = ['/admin', '/admin/', '/admin/posts/', '/api/admin/me', '/api/admin/posts', '/mcp'];
const SLUG = 'shipping-a-blog-on-cloudflare-workers';

let keyPair;

beforeAll(async () => {
  keyPair = await generateAccessKeyPair();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function call(customEnv, path, init, host = HOST) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://${host}${path}`, init), customEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function signedIn(claims = {}) {
  const jwks = await jwksFor(keyPair.publicKey, 'preview-key');
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(jwks)));
  const token = await signAccessToken({
    privateKey: keyPair.privateKey,
    kid: 'preview-key',
    claims: { email: 'grant@mysite.com', aud: 'preview-aud', ...claims },
  });
  return { headers: { 'Cf-Access-Jwt-Assertion': token } };
}

describe('preview without Access fully configured — admin paths are always 404', () => {
  for (const [name, access] of [
    ['neither var', {}],
    ['only the team domain', { ACCESS_TEAM_DOMAIN: TEAM }],
    ['only the audience', { ACCESS_AUD: 'preview-aud' }],
    ['empty vars', { ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '' }],
  ]) {
    for (const path of ADMIN_PATHS) {
      it(`blocks ${path} with ${name}`, async () => {
        const res = await call({ ...PREVIEW, ...access }, path);
        expect(res.status).toBe(404);
        expect(res.headers.get('Cache-Control')).toBe('no-store');
      });
    }
  }

  it('blocks them on the default admin hostname too, where a live site would allow it', async () => {
    const res = await call(PREVIEW, '/admin/', undefined, DEFAULT_ADMIN_HOST);
    expect(res.status).toBe(404);
  });
});

describe('preview with Access configured — admin paths need a valid identity', () => {
  for (const path of ADMIN_PATHS) {
    it(`401s ${path} with no JWT`, async () => {
      const res = await call({ ...PREVIEW, ...ACCESS }, path);
      expect(res.status).toBe(401);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    });
  }

  it('401s a JWT issued for another Access application', async () => {
    const res = await call({ ...PREVIEW, ...ACCESS }, '/api/admin/me', await signedIn({ aud: 'live-site-aud' }));
    expect(res.status).toBe(401);
  });

  it('403s a valid identity with no authors row', async () => {
    const res = await call({ ...PREVIEW, ...ACCESS }, '/api/admin/me', await signedIn({ email: 'nobody@mysite.com' }));
    expect(res.status).toBe(403);
  });

  it('serves the admin page and API to a provisioned author, never cacheable', async () => {
    const init = await signedIn();
    const page = await call({ ...PREVIEW, ...ACCESS }, '/admin/', init);
    expect(page.status).toBe(200);
    expect(page.headers.get('Cache-Control')).toBe('private, no-store');
    expect(page.headers.get('X-Frame-Options')).toBe('DENY');

    const me = await call({ ...PREVIEW, ...ACCESS }, '/api/admin/me', init);
    expect(me.status).toBe(200);
    expect((await me.json()).data.email).toBe('grant@mysite.com');
  });
});

describe('preview — the public site on the same hostname', () => {
  it('serves the home page at / rather than redirecting to the admin', async () => {
    const res = await call({ ...PREVIEW, ...ACCESS }, '/');
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Frame-Options')).toBeNull();
  });

  it('serves a post', async () => {
    expect((await call({ ...PREVIEW, ...ACCESS }, `/posts/${SLUG}`)).status).toBe(200);
  });

  it('still blocks the template shells', async () => {
    expect((await call({ ...PREVIEW, ...ACCESS }, '/collection/')).status).toBe(404);
  });

  it('does not use the edge cache', async () => {
    const path = `/posts/${SLUG}`;
    const live = await call({ ...env, EDGE_CACHE: 'on' }, path, undefined, 'preview-cache-check.mysite.com');
    expect(live.headers.get('X-Edge-Cache')).toBe('MISS');
    const preview = await call({ ...PREVIEW, EDGE_CACHE: 'on' }, path);
    expect(preview.headers.get('X-Edge-Cache')).toBeNull();
  });
});

describe('PREVIEW_MODE set on a live site changes nothing', () => {
  for (const [name, hosts] of [
    ['both hostnames', { ADMIN_HOST: 'admin.live.example', PUBLIC_HOST: 'live.example' }],
    ['only ADMIN_HOST', { ADMIN_HOST: 'admin.live.example' }],
    ['only PUBLIC_HOST', { PUBLIC_HOST: 'live.example' }],
  ]) {
    it(`keeps admin paths 404 on the public host with ${name}, even for a valid identity`, async () => {
      const init = await signedIn();
      for (const path of ADMIN_PATHS) {
        const res = await call({ ...PREVIEW, ...ACCESS, ...hosts }, path, init, 'live.example');
        expect(res.status).toBe(404);
      }
    });
  }
});

describe('any value other than "on" is off', () => {
  for (const value of ['off', 'true', '', undefined]) {
    it(`${JSON.stringify(value)} keeps admin paths 404`, async () => {
      const res = await call({ ...env, ...ACCESS, PREVIEW_MODE: value }, '/admin/', await signedIn());
      expect(res.status).toBe(404);
    });
  }
});
