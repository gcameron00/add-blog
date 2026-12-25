/**
 * Every unexpected error is logged with its message in the text. Workers Logs
 * keeps the stack trace of an Error passed to console.error, but not its
 * message, so without this the log says where something failed but not why.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFail, withErrors } from './admin-http.js';
import { handleMcp } from './mcp.js';
import { resolveAuthor } from './auth.js';

const REASON = 'D1_ERROR: internal error';
const MCP_URL = 'https://blog-admin.mysite.com/mcp';

/** env.DB, except that any query whose SQL matches `pattern` fails. */
function failingDb(pattern) {
  return {
    prepare(sql) {
      if (pattern.test(sql)) throw new Error(REASON);
      return env.DB.prepare(sql);
    },
    batch: (statements) => env.DB.batch(statements),
  };
}

async function mcp(db, method, params, sessionId) {
  const headers = { 'Content-Type': 'application/json', ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}) };
  const request = new Request(MCP_URL, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const identity = { email: 'grant@mysite.com', author: await resolveAuthor(env.DB, 'grant@mysite.com') };
  return handleMcp(request, new URL(MCP_URL), { env: { ...env, DB: db }, ctx: createExecutionContext(), identity });
}

describe('unexpected errors', () => {
  let log;
  beforeEach(() => { log = vi.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => vi.restoreAllMocks());

  it('admin API: logs the reason and does not send it to the browser', async () => {
    const res = await withErrors(async () => { throw new Error(REASON); });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain(REASON);
    expect(log.mock.calls[0][0]).toBe(`Unexpected error: ${REASON}`);
  });

  it('admin API: does not log an expected error', async () => {
    const res = await withErrors(async () => apiFail(404, 'not_found', 'No such post.'));
    expect(res.status).toBe(404);
    expect(log).not.toHaveBeenCalled();
  });

  it('MCP tool: logs the tool and the reason', async () => {
    const sessionId = (await mcp(env.DB, 'initialize', { protocolVersion: '2025-06-18' })).headers.get('Mcp-Session-Id');
    const res = await mcp(failingDb(/FROM posts/i), 'tools/call', { name: 'list_posts', arguments: {} }, sessionId);
    const body = await res.json();
    expect(body.result.isError).toBe(true);
    expect(JSON.stringify(body)).not.toContain(REASON);
    expect(log.mock.calls[0][0]).toBe(`MCP tool list_posts failed: ${REASON}`);
  });

  it('MCP method: logs the method and the reason', async () => {
    const res = await mcp(failingDb(/INSERT/i), 'initialize', { protocolVersion: '2025-06-18' });
    expect((await res.json()).error.code).toBe(-32603);
    expect(log.mock.calls[0][0]).toBe(`MCP initialize failed: ${REASON}`);
  });
});
