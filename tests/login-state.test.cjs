'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loginState } = require('../src/login-state.cjs');

function browser() {
  const cookies = new Map();
  return {
    cookies,
    header() { return [...cookies].map(([name, entry]) => name + '=' + entry.value).join('; '); },
    cookie(name, value, options) { cookies.set(name, {value, options}); },
    clearCookie(name) { cookies.delete(name); },
  };
}

test('independent login cookies survive a Passport session change and expire in five minutes', () => {
  const state = loginState('https://ui.example');
  const client = browser();
  const first = 'a'.repeat(43), second = 'b'.repeat(43);
  const one = state.start(client, first);
  const two = state.start(client, second);
  assert.notEqual(one, two);
  for (const [name, {value, options}] of client.cookies) {
    assert.match(name, /^__Host-/);
    assert.deepEqual(options, {httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: 300000});
    assert.notEqual(value, one);
    assert.notEqual(value, two);
  }
  assert.equal(state.take(client, client.header(), first), one);
  assert.equal(client.cookies.size, 1);
  assert.equal(state.take(client, client.header(), first), undefined);
  assert.equal(state.take(client, 'sid=new; ' + client.header(), second), two);
  assert.equal(client.cookies.size, 0);
});

test('missing, malformed and ambiguous cookies fail closed and logout clears outstanding attempts', () => {
  const state = loginState('http://127.0.0.1:8080');
  const client = browser();
  const id = 'c'.repeat(43);
  state.start(client, id);
  const header = client.header();
  assert.equal([...client.cookies.values()][0].options.secure, false);
  assert.equal(state.take(client, undefined, id), undefined);
  assert.equal(state.take(client, header, 'not a state'), undefined);
  assert.equal(state.take(client, header + '; ' + header, id), undefined);
  assert.equal(state.take(client, header.replace(/=.*/, '=bad'), id), undefined);
  state.clear(client, header);
  assert.equal(client.cookies.size, 0);
});

test('abandoned sign-ins are bounded without counting other application cookies', () => {
  const state = loginState('https://ui.example');
  const client = browser();
  for (let i = 0; i < 12; i++) {
    assert.equal(state.full('hyperdx.sid=existing; ' + client.header()), false);
    state.start(client, String(i).padStart(43, '0'));
  }
  assert.equal(state.full(client.header()), true);
  state.take(client, client.header(), '0'.repeat(43));
  assert.equal(state.full(client.header()), false);
});
