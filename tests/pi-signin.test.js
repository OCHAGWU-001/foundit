const test = require('node:test');
const assert = require('node:assert');
const PiSignIn = require('../pi-signin.js');

test('public client ID is configured (not a placeholder)', () => {
  assert.equal(PiSignIn.isPlaceholderClientId(PiSignIn.config.clientId), false);
  assert.match(PiSignIn.config.clientId, /^[A-Za-z0-9_-]{20,}$/);
  assert.equal(PiSignIn.isPlaceholderClientId('real-public-id-123'), false);
  assert.equal(PiSignIn.isPlaceholderClientId(''), true);
});

test('Testnet client ID is used on sandbox hosts only, Mainnet preserved', () => {
  const { mainnetClientId, testnetClientId } = PiSignIn.config;
  assert.match(mainnetClientId, /^[A-Za-z0-9_-]{20,}$/);
  assert.match(testnetClientId, /^[A-Za-z0-9_-]{20,}$/);
  assert.notEqual(testnetClientId, mainnetClientId);
  // Sandbox / staging / localhost -> Testnet
  assert.equal(PiSignIn.clientIdForHost('foundit-sandbox.vercel.app', ''), testnetClientId);
  assert.equal(PiSignIn.clientIdForHost('foundit-git-staging-user.vercel.app', ''), testnetClientId);
  assert.equal(PiSignIn.clientIdForHost('localhost', ''), testnetClientId);
  assert.equal(PiSignIn.clientIdForHost('foundit-eight-lake.vercel.app', '?sandbox'), testnetClientId);
  // Production -> Mainnet, unchanged
  assert.equal(PiSignIn.clientIdForHost('foundit-eight-lake.vercel.app', ''), mainnetClientId);
  assert.equal(PiSignIn.clientIdForHost('founditforpi1246.pinet.com', ''), mainnetClientId);
  assert.equal(PiSignIn.config.clientId, mainnetClientId); // no host in tests = Mainnet
  // Sandbox authorize URL carries the Testnet ID + sandbox redirect
  const url = new URL(PiSignIn.buildAuthorizeUrl(
    PiSignIn.resolveConfig('foundit-sandbox.vercel.app', ''),
    'https://foundit-sandbox.vercel.app',
    'abc123state'
  ));
  assert.equal(url.searchParams.get('client_id'), testnetClientId);
  assert.equal(url.searchParams.get('redirect_uri'), 'https://foundit-sandbox.vercel.app/signin/callback.html');
});

test('authorize URL follows the official implicit flow', () => {
  const url = new URL(PiSignIn.buildAuthorizeUrl(
    { ...PiSignIn.config, clientId: 'test-client' },
    'https://example.vercel.app',
    'abc123state'
  ));
  assert.equal(url.origin + url.pathname, 'https://accounts.pinet.com/oauth/authorize');
  assert.equal(url.searchParams.get('client_id'), 'test-client');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://example.vercel.app/signin/callback.html');
  assert.equal(url.searchParams.get('response_type'), 'token');
  assert.equal(url.searchParams.get('scope'), 'username');
  assert.equal(url.searchParams.get('state'), 'abc123state');
});

test('state generation is hex and uses the injected randomness', () => {
  const s = PiSignIn.generateState((n) => new Uint8Array(n).fill(0xab));
  assert.equal(s, 'ab'.repeat(16));
});

test('callback fragment parsing (success and error)', () => {
  const ok = PiSignIn.parseCallbackFragment('#access_token=tok123&token_type=Bearer&state=xyz');
  assert.deepEqual(ok, { accessToken: 'tok123', tokenType: 'Bearer', state: 'xyz', error: '', errorDescription: '' });
  const bad = PiSignIn.parseCallbackFragment('#error=access_denied&error_description=User%20said%20no');
  assert.equal(bad.error, 'access_denied');
  assert.equal(bad.errorDescription, 'User said no');
});

function fakeDeps(hash, storedState, fetchImpl) {
  const store = new Map(storedState ? [['piSigninState', storedState]] : []);
  const calls = { replaced: null };
  return {
    calls,
    store,
    deps: {
      location: { hash, pathname: '/signin/callback.html', search: '' },
      sessionStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, v),
        removeItem: (k) => store.delete(k)
      },
      history: { replaceState: (_s, _t, url) => { calls.replaced = url; } },
      fetch: fetchImpl
    }
  };
}

test('callback verifies state, clears fragment, calls /v2/me with bearer token', async () => {
  let seenUrl = ''; let seenAuth = '';
  const { deps, calls, store } = fakeDeps('#access_token=tok123&state=xyz', 'xyz', async (url, opts) => {
    seenUrl = url; seenAuth = opts.headers.Authorization;
    return { ok: true, status: 200, json: async () => ({ username: '9JA360', uid: 'u1' }) };
  });
  const me = await PiSignIn.handlePiSignInCallback(deps);
  assert.equal(me.username, '9JA360');
  assert.equal(seenUrl, 'https://api.minepi.com/v2/me');
  assert.equal(seenAuth, 'Bearer tok123');
  assert.equal(calls.replaced, '/signin/callback.html'); // fragment cleared
  assert.equal(store.get('piSigninUsername'), '9JA360');
  assert.equal(store.has('piSigninState'), false); // state single-use
});

test('callback rejects state mismatch, OAuth errors and failed /me', async () => {
  const noFetch = async () => { throw new Error('fetch must not be called'); };
  await assert.rejects(
    PiSignIn.handlePiSignInCallback(fakeDeps('#access_token=t&state=WRONG', 'xyz', noFetch).deps),
    /state mismatch/
  );
  await assert.rejects(
    PiSignIn.handlePiSignInCallback(fakeDeps('#error=access_denied&state=xyz', 'xyz', noFetch).deps),
    /Pi Sign-In failed: access_denied/
  );
  await assert.rejects(
    PiSignIn.handlePiSignInCallback(fakeDeps('#state=xyz', 'xyz', noFetch).deps),
    /did not return an access token/
  );
  await assert.rejects(
    PiSignIn.handlePiSignInCallback(fakeDeps('#access_token=t&state=xyz', 'xyz',
      async () => ({ ok: false, status: 401, json: async () => ({}) })).deps),
    /HTTP 401/
  );
});
