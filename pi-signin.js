/*
 * Pi Sign-In (web OAuth) for FoundIt for Pi.
 *
 * This is SEPARATE from the Pi Browser SDK flow in app.js
 * (Pi.init / Pi.authenticate(['username','payments']) / Pi.createPayment),
 * which is unchanged. Pi Sign-In lets a Pioneer sign in with their Pi
 * account on the regular web, outside Pi Browser. It only proves identity
 * (scope: username) - payments still go through the Pi SDK in Pi Browser.
 *
 * Official flow (Pi Docs, "Pi Sign-in", implicit flow):
 *   1. Redirect to https://accounts.pinet.com/oauth/authorize with
 *      client_id, redirect_uri, response_type=token, scope=username, state.
 *   2. Pi redirects back to redirect_uri with the access token in the URL
 *      fragment (#access_token=...&state=...), or #error=... on failure.
 *   3. Verify state, clear the fragment, then call
 *      GET https://api.minepi.com/v2/me with Authorization: Bearer <token>
 *      to get the verified username.
 *
 * Pi Sign-In is enabled in the Pi Developer Console and the redirect URI
 * is registered exactly. The client ID below is public (implicit flow
 * has no client secret) - never put any secret here.
 */
(function (root) {
  'use strict';

  // ------------------------------------------------------------------
  // CONFIG - the ONLY place to paste the public Pi Sign-In client ID.
  // ------------------------------------------------------------------
  var PI_SIGNIN_CONFIG = {
    // Public OAuth Client IDs from Pi Developer Console (Pi Sign-In enabled).
    // Mainnet (Production) - used on the production hostname only.
    mainnetClientId: 'jmu8SErg4m42Ul2RvM7Fr54gCpvbd752_g7XlHWMPMw',
    // Testnet (Staging) - used ONLY on sandbox/staging/localhost hosts,
    // with redirect https://foundit-sandbox.vercel.app/signin/callback.html
    testnetClientId: 'nRYfVQAxbKjGTdzmp7vcETSrmXWmWvKPxag74awA9OI',
    authorizeUrl: 'https://accounts.pinet.com/oauth/authorize',
    meUrl: 'https://api.minepi.com/v2/me',
    scope: 'username',
    // Must match the redirect URI registered in the Developer Console
    // exactly (scheme + host + this path).
    redirectPath: '/signin/callback.html'
  };

  // Pi Testnet sandbox detection - mirrors isSandboxHost() in logic.js:
  // staging/sandbox hostnames, localhost, or ?sandbox. Production
  // hostnames contain none of these markers and stay on Mainnet.
  function isSandboxHost(hostname, search) {
    var h = String(hostname || '').toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' ||
      h.indexOf('sandbox') !== -1 || h.indexOf('staging') !== -1 ||
      new URLSearchParams(search || '').has('sandbox');
  }

  function clientIdForHost(hostname, search) {
    return isSandboxHost(hostname, search)
      ? PI_SIGNIN_CONFIG.testnetClientId
      : PI_SIGNIN_CONFIG.mainnetClientId;
  }

  // Config with the client ID resolved for the given host.
  function resolveConfig(hostname, search) {
    var resolved = {};
    for (var k in PI_SIGNIN_CONFIG) resolved[k] = PI_SIGNIN_CONFIG[k];
    resolved.clientId = clientIdForHost(hostname, search);
    return resolved;
  }

  // Default (no host known, e.g. tests): Mainnet, preserving production.
  PI_SIGNIN_CONFIG.clientId = clientIdForHost(
    root.location && root.location.hostname,
    root.location && root.location.search
  );

  var STATE_KEY = 'piSigninState';
  var USERNAME_KEY = 'piSigninUsername';

  function isPlaceholderClientId(clientId) {
    return !clientId || /^REPLACE_WITH_/.test(String(clientId).trim());
  }

  function generateState(randomBytes) {
    var bytes;
    if (typeof randomBytes === 'function') {
      bytes = randomBytes(16);
    } else if (root.crypto && root.crypto.getRandomValues) {
      bytes = root.crypto.getRandomValues(new Uint8Array(16));
    } else {
      throw new Error('Secure random generator unavailable in this browser.');
    }
    return Array.prototype.map.call(bytes, function (b) {
      return ('0' + b.toString(16)).slice(-2);
    }).join('');
  }

  function buildAuthorizeUrl(config, origin, state) {
    var params = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: origin + config.redirectPath,
      response_type: 'token',
      scope: config.scope,
      state: state
    });
    return config.authorizeUrl + '?' + params.toString();
  }

  // Parse an OAuth callback fragment ("#access_token=..&state=.." or
  // "#error=..&error_description=.."). Returns a plain object.
  function parseCallbackFragment(hash) {
    var raw = String(hash || '').replace(/^#/, '');
    var params = new URLSearchParams(raw);
    return {
      accessToken: params.get('access_token') || '',
      tokenType: params.get('token_type') || '',
      state: params.get('state') || '',
      error: params.get('error') || '',
      errorDescription: params.get('error_description') || ''
    };
  }

  function startPiSignIn() {
    // Resolve at click time from the actual host, so the sandbox
    // (Testnet) deployment uses the Testnet client ID and production
    // keeps using the Mainnet client ID.
    var config = resolveConfig(root.location.hostname, root.location.search);
    if (isPlaceholderClientId(config.clientId)) {
      // Client ID not supplied yet: do not send the user to a broken
      // OAuth page. Tell them plainly instead.
      return { ok: false, reason: 'not-configured' };
    }
    var state = generateState();
    try { root.sessionStorage.setItem(STATE_KEY, state); } catch (e) { /* private mode */ }
    root.location.assign(buildAuthorizeUrl(config, root.location.origin, state));
    return { ok: true };
  }

  // Runs on signin/callback.html. deps are injectable for tests.
  async function handlePiSignInCallback(deps) {
    deps = deps || {};
    var loc = deps.location || root.location;
    var storage = deps.sessionStorage || root.sessionStorage;
    var fetchFn = deps.fetch || root.fetch;
    var historyObj = deps.history || root.history;

    var result = parseCallbackFragment(loc.hash);

    // Clear the fragment immediately so the access token does not linger
    // in the address bar, browser history, or any copied link.
    try {
      historyObj.replaceState(null, '', loc.pathname + loc.search);
    } catch (e) { /* non-fatal */ }

    var expectedState = '';
    try {
      expectedState = storage.getItem(STATE_KEY) || '';
      storage.removeItem(STATE_KEY); // state is single-use
    } catch (e) { /* ignore */ }

    if (result.error) {
      throw new Error(result.errorDescription || ('Pi Sign-In failed: ' + result.error));
    }
    if (!result.accessToken) {
      throw new Error('Pi Sign-In did not return an access token. Please try again.');
    }
    if (!expectedState || result.state !== expectedState) {
      throw new Error('Pi Sign-In security check failed (state mismatch). Please start sign-in again.');
    }

    var response = await fetchFn(PI_SIGNIN_CONFIG.meUrl, {
      headers: { Authorization: 'Bearer ' + result.accessToken }
    });
    if (!response.ok) {
      throw new Error('Pi could not verify your sign-in (HTTP ' + response.status + '). Please try again.');
    }
    var me = await response.json();
    if (!me || !me.username) {
      throw new Error('Pi verified the token but returned no username. Please try again.');
    }
    // Keep only the username for display. The access token is deliberately
    // NOT stored.
    try { storage.setItem(USERNAME_KEY, me.username); } catch (e) { /* ignore */ }
    return { username: me.username, uid: me.uid || '' };
  }

  function signedInUsername() {
    try { return root.sessionStorage.getItem(USERNAME_KEY) || ''; } catch (e) { return ''; }
  }

  // Wire the "Sign in with Pi" (web) button on the home page, if present.
  function initPiSignInButton() {
    var btn = document.getElementById('piSignInBtn');
    if (!btn) return;
    var status = document.getElementById('piSignInStatus');
    function showStatus(text) { if (status) { status.textContent = text; status.hidden = false; } }
    var username = signedInUsername();
    if (username) {
      btn.textContent = '@' + username;
      showStatus('Signed in with Pi (web) as @' + username + '. Payments still happen inside Pi Browser.');
    }
    btn.addEventListener('click', function () {
      try {
        var r = startPiSignIn();
        if (!r.ok) {
          showStatus( 'Pi Sign-In (web) is being configured for FoundIt - please use the Pi Browser sign-in for now.');
        }
      } catch (e) {
        showStatus('Pi Sign-In could not start: ' + e.message);
      }
    });
  }

  var api = {
    config: PI_SIGNIN_CONFIG,
    isSandboxHost: isSandboxHost,
    clientIdForHost: clientIdForHost,
    resolveConfig: resolveConfig,
    isPlaceholderClientId: isPlaceholderClientId,
    generateState: generateState,
    buildAuthorizeUrl: buildAuthorizeUrl,
    parseCallbackFragment: parseCallbackFragment,
    startPiSignIn: startPiSignIn,
    handlePiSignInCallback: handlePiSignInCallback,
    signedInUsername: signedInUsername,
    initPiSignInButton: initPiSignInButton
  };

  root.PiSignIn = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initPiSignInButton);
    } else {
      initPiSignInButton();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
