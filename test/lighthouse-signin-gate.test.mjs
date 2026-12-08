import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  access_token_from_cookies,
  create_lighthouse_signin_gate,
  create_session_verifier,
  lighthouse_signin_gate_config,
  signin_redirect_url
} from '../src/lighthouse-signin-gate.mjs';

const DELIVERY = '/v1/civic-genome/snapshots/validate';
const ON = {
  KALEIDOSCOPE_REQUIRE_LIGHTHOUSE_SIGNIN: 'true',
  LIGHTHOUSE_SUPABASE_URL: 'https://wepxlinwbjrkqdzkqpar.supabase.co/',
  LIGHTHOUSE_SUPABASE_ANON_KEY: 'public-anon-key'
};
const COOKIE = 'sb-wepxlinwbjrkqdzkqpar-auth-token';

function session_cookie(session, chunk_size = 40) {
  const value = JSON.stringify(session);
  const parts = [];
  for (let i = 0, n = 0; i < value.length; i += chunk_size, n += 1) {
    parts.push(`${COOKIE}.${n}=${encodeURIComponent(value.slice(i, i + chunk_size))}`);
  }
  return parts.join('; ');
}

function gate_with(env, verify) {
  return create_lighthouse_signin_gate({ config: lighthouse_signin_gate_config(env), delivery_path: DELIVERY, verify });
}

test('off unless the switch is exactly "true": nothing is gated', async () => {
  for (const flag of [undefined, '', '1', 'TRUE', 'yes']) {
    const gate = gate_with({ ...ON, KALEIDOSCOPE_REQUIRE_LIGHTHOUSE_SIGNIN: flag }, async () => null);
    assert.equal(await gate({ method: 'GET', url: '/', headers: {} }), null);
  }
});

test('on but not configured refuses everything except machine routes (fails closed)', async () => {
  const gate = gate_with({ KALEIDOSCOPE_REQUIRE_LIGHTHOUSE_SIGNIN: 'true' }, async () => ({ id: 'u' }));
  const response = await gate({ method: 'GET', url: '/', headers: { cookie: session_cookie({ access_token: 't' }) } });
  assert.equal(response.status, 503);
  assert.equal(await gate({ method: 'GET', url: '/health', headers: {} }), null);
});

test('machine routes stay open: health, status, signed snapshot delivery', async () => {
  const gate = gate_with(ON, async () => null);
  assert.equal(await gate({ method: 'GET', url: '/health', headers: {} }), null);
  assert.equal(await gate({ method: 'GET', url: '/v1/status', headers: {} }), null);
  assert.equal(await gate({ method: 'POST', url: DELIVERY, headers: {} }), null);
  assert.notEqual(await gate({ method: 'GET', url: DELIVERY, headers: {} }), null);
  assert.notEqual(await gate({ method: 'POST', url: '/v1/diff', headers: {} }), null);
});

test('signed out: a page visit is sent to the Lighthouse sign-in and back', async () => {
  const gate = gate_with(ON, async () => null);
  const response = await gate({ method: 'GET', url: '/state-response?x=1', headers: { accept: 'text/html' } });
  assert.equal(response.status, 302);
  const location = new URL(response.headers.location);
  assert.equal(location.origin + location.pathname, 'https://lighthouse.columbiacitycustomllc.com/login');
  assert.equal(location.searchParams.get('interactive'), '1');
  assert.equal(location.searchParams.get('return_to'), 'https://kaleidoscope.columbiacitycustomllc.com/state-response?x=1');
});

test('signed out: a data request gets 401, not a redirect', async () => {
  const gate = gate_with(ON, async () => null);
  const response = await gate({ method: 'GET', url: '/v1/app', headers: { accept: 'application/json' } });
  assert.equal(response.status, 401);
});

test('signed in with a sign-in Lighthouse confirms: let through', async () => {
  const seen = [];
  const gate = gate_with(ON, async (token) => { seen.push(token); return { id: 'user-1' }; });
  const cookie = session_cookie({ access_token: 'token-abc', refresh_token: 'r', user: { id: 'user-1' } });
  assert.equal(await gate({ method: 'GET', url: '/', headers: { cookie, accept: 'text/html' } }), null);
  assert.deepEqual(seen, ['token-abc']);
});

test('a token Lighthouse rejects is treated as signed out', async () => {
  const gate = gate_with(ON, async () => null);
  const cookie = session_cookie({ access_token: 'forged' });
  const response = await gate({ method: 'GET', url: '/', headers: { cookie, accept: 'text/html' } });
  assert.equal(response.status, 302);
});

test('reads chunked cookies and ignores broken ones', () => {
  assert.equal(access_token_from_cookies(session_cookie({ access_token: 'x'.repeat(200) }, 30), COOKIE), 'x'.repeat(200));
  assert.equal(access_token_from_cookies(`${COOKIE}.0=%E0%A4%A`, COOKIE), null);
  assert.equal(access_token_from_cookies(`${COOKIE}.0=not-json`, COOKIE), null);
  assert.equal(access_token_from_cookies(`${COOKIE}.1=orphan`, COOKIE), null);
  assert.equal(access_token_from_cookies('', COOKIE), null);
});

test('the verifier asks Lighthouse Supabase, caches a yes for a minute, never caches a no', async () => {
  const config = lighthouse_signin_gate_config(ON);
  let calls = 0;
  let answer = { ok: true, json: async () => ({ id: 'user-1' }) };
  let clock = 0;
  const verify = create_session_verifier(config, async (url, init) => {
    calls += 1;
    assert.equal(url, 'https://wepxlinwbjrkqdzkqpar.supabase.co/auth/v1/user');
    assert.equal(init.headers.authorization, 'Bearer tok');
    assert.equal(init.headers.apikey, 'public-anon-key');
    return answer;
  }, () => clock);
  assert.deepEqual(await verify('tok'), { id: 'user-1' });
  assert.deepEqual(await verify('tok'), { id: 'user-1' });
  assert.equal(calls, 1);
  clock = 61_000;
  answer = { ok: false, json: async () => ({}) };
  assert.equal(await verify('tok'), null);
  assert.equal(await verify('tok'), null);
  assert.equal(calls, 3);
});

test('an unreachable Supabase means not signed in', async () => {
  const verify = create_session_verifier(lighthouse_signin_gate_config(ON), async () => { throw new Error('down'); });
  assert.equal(await verify('tok'), null);
});

test('the return address is always this site, whatever the request claims', () => {
  const config = lighthouse_signin_gate_config(ON);
  const target = new URL(signin_redirect_url(config, '//evil.example/path'));
  assert.ok(target.searchParams.get('return_to').startsWith('https://kaleidoscope.columbiacitycustomllc.com/'));
});
