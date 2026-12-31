'use strict';

const { createHash, randomBytes } = require('node:crypto');
const lifetime = 300_000;
const token = /^[A-Za-z0-9_-]{43}$/;
const digest = value => createHash('sha256').update(value).digest('hex');

// Each tab gets an independent browser secret. Passport can rotate its own
// session after any callback without invalidating the other pending states.
function loginState(origin) {
  const secure = new URL(origin).protocol === 'https:';
  const prefix = secure ? '__Host-hyperdx.oidc.' : 'hyperdx.oidc.';
  const options = { httpOnly: true, secure, sameSite: 'lax', path: '/' };

  function cookies(header = '') {
    return header.split(';').map(pair => pair.trim().split(/=(.*)/s, 2))
      .filter(([name]) => name.startsWith(prefix) && token.test(name.slice(prefix.length)));
  }

  function start(res, state) {
    const secret = randomBytes(32).toString('base64url');
    res.cookie(prefix + state, secret, { ...options, maxAge: lifetime });
    return digest(secret);
  }

  function take(res, header, state) {
    if (!state || !token.test(state)) return;
    const matches = cookies(header).filter(([name]) => name === prefix + state);
    if (matches.length !== 1 || !token.test(matches[0][1])) return;
    res.clearCookie(prefix + state, options);
    return digest(matches[0][1]);
  }

  function clear(res, header) {
    for (const [name] of cookies(header)) res.clearCookie(name, options);
  }

  // Bound header growth if a browser repeatedly abandons the provider page.
  return { start, take, clear, full: header => cookies(header).length >= 12, lifetime };
}

module.exports = { loginState };
