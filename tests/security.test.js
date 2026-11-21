'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const security = require('../server/security');

function request(port, pathname, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function withApp(configure, run) {
  const app = express();
  configure(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await run(server.address().port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('redactSensitive scrubs Gemini, OpenAI, GitHub, Bearer, .env, PEM and long numbers', () => {
  const gemini = `AIza${'A'.repeat(35)}`;
  const geminiAuth = `AQ.${'Ab8RN6JmMNhw88QOyGOYQqWcvLIK0Gw2Cf2qTWImPVQnJVuvA'}`;
  const openai = 'sk-proj-abcdefghijklmnop1234567890';
  const github = `ghp_${'a'.repeat(30)}`;
  const bearer = 'Bearer abcdefghijklmnopqrstuvwxyz123456';
  const envLine = 'OPENAI_API_KEY=super-secret-value';
  const privateKey = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----';
  const card = '4111 1111 1111 1111';

  assert.equal(security.redactSensitive(gemini), '[REDACTED:GEMINI_KEY]');
  assert.equal(security.redactSensitive(geminiAuth), '[REDACTED:GEMINI_AUTH_KEY]');
  assert.equal(security.redactSensitive(openai), '[REDACTED:OPENAI_KEY]');
  assert.equal(security.redactSensitive(github), '[REDACTED:GITHUB_TOKEN]');
  assert.match(security.redactSensitive(bearer), /^Bearer \[REDACTED:AUTH_HEADER\]$/);
  assert.equal(security.redactSensitive(envLine), 'OPENAI_API_KEY=[REDACTED:ENV_SECRET]');
  assert.equal(security.redactSensitive(privateKey), '[REDACTED:PRIVATE_KEY]');
  assert.equal(security.redactSensitive(card), '[REDACTED:NUMBER]');
});

test('redactSensitive leaves normal prose alone and is idempotent', () => {
  const text = 'Deploy the backend at 10:30, then ping me.';
  assert.equal(security.redactSensitive(text), text);
  const once = security.redactSensitive('token: sk-abcdefghijklmnopqrstuvwx');
  assert.equal(security.redactSensitive(once), once);
});

test('maskSecret never exposes the full key', () => {
  const key = 'AIzaSySuperSecretValue123456789012345678';
  const masked = security.maskSecret(key);
  assert.equal(masked, '****5678');
  assert.ok(!masked.includes(key));
  assert.equal(security.maskSecret(''), '');
});

test('safeEqual compares timing-safely and rejects mismatches', () => {
  assert.equal(security.safeEqual('abc', 'abc'), true);
  assert.equal(security.safeEqual('abc', 'abd'), false);
  assert.equal(security.safeEqual('abc', ''), false);
  assert.equal(security.safeEqual(undefined, 'abc'), false);
});

test('checkRequestOrigin rejects foreign Host and Origin', () => {
  const port = 4817;
  assert.equal(security.checkRequestOrigin({ host: `127.0.0.1:${port}` }, port).ok, true);
  assert.equal(security.checkRequestOrigin({ host: `localhost:${port}`, origin: `http://127.0.0.1:${port}` }, port).ok, true);
  assert.deepEqual(security.checkRequestOrigin({ host: 'evil.example:4817' }, port), { ok: false, reason: 'bad_host' });
  assert.deepEqual(security.checkRequestOrigin({ host: `127.0.0.1:${port}`, origin: 'http://evil.example' }, port), {
    ok: false,
    reason: 'bad_origin',
  });
  assert.equal(security.checkRequestOrigin({}, port).ok, false);
});

test('hostOriginGuard + requireSession middleware reject bad requests', async () => {
  let port = 0;
  const token = 'session-token-value';
  await withApp(
    (app) => {
      app.use(security.hostOriginGuard(() => port));
      app.use('/api', security.requireSession(() => token));
      app.get('/api/secret', (req, res) => res.json({ ok: true }));
    },
    async (boundPort) => {
      port = boundPort;

      const noToken = await request(port, '/api/secret');
      assert.equal(noToken.status, 401);

      const good = await request(port, '/api/secret', { headers: { 'X-Nero-Session': token } });
      assert.equal(good.status, 200);
      assert.equal(JSON.parse(good.body).ok, true);

      const badHost = await request(port, '/api/secret', { headers: { Host: 'evil.example', 'X-Nero-Session': token } });
      assert.equal(badHost.status, 403);

      const badOrigin = await request(port, '/api/secret', {
        headers: { Origin: 'http://evil.example', 'X-Nero-Session': token },
      });
      assert.equal(badOrigin.status, 403);

      const sameOrigin = await request(port, '/api/secret', {
        headers: { Origin: `http://127.0.0.1:${port}`, 'X-Nero-Session': token },
      });
      assert.equal(sameOrigin.status, 200);
    },
  );
});

test('rate limiter blocks after the configured budget and resets', async () => {
  const limiter = security.createRateLimiter({ windowMs: 60_000, max: 2 });
  let port = 0;
  await withApp(
    (app) => {
      app.use(limiter);
      app.get('/ping', (req, res) => res.json({ ok: true }));
    },
    async (boundPort) => {
      port = boundPort;
      assert.equal((await request(port, '/ping')).status, 200);
      assert.equal((await request(port, '/ping')).status, 200);
      assert.equal((await request(port, '/ping')).status, 429);
      limiter.reset();
      assert.equal((await request(port, '/ping')).status, 200);
    },
  );
});
