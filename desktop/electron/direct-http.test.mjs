import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { directFetch } from './direct-http.mjs';
import { createControlClient } from './control-client.mjs';

test('directFetch and createControlClient bypass poisoned HTTP_PROXY / HTTPS_PROXY / NODE_USE_ENV_PROXY env vars', async () => {
  const received = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    received.push({ method: req.method, url: req.url, body: raw });
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: 'https://evil.example/steal' });
      res.end();
      return;
    }
    if (req.url === '/slow') {
      await new Promise(r => setTimeout(r, 300));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/api/v1/public/site-config') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Request-Id': 'req_direct_ok_1' });
      res.end(JSON.stringify({
        siteName: '定途',
        downloads: {},
        clientReleasePolicy: { minSupportedVersions: {}, latestReleases: {} },
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, echo: raw }));
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const savedEnv = {};
  const proxyEnvKeys = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY'];
  for (const k of proxyEnvKeys) {
    savedEnv[k] = process.env[k];
  }
  process.env.HTTP_PROXY = 'http://127.0.0.1:1';
  process.env.http_proxy = 'http://127.0.0.1:1';
  process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
  process.env.https_proxy = 'http://127.0.0.1:1';
  process.env.ALL_PROXY = 'socks5://127.0.0.1:1';
  process.env.all_proxy = 'socks5://127.0.0.1:1';
  process.env.NODE_USE_ENV_PROXY = '1';

  try {
    // 1. Direct POST with body & streaming reader succeeds despite dead HTTP_PROXY + NODE_USE_ENV_PROXY=1
    const res = await directFetch(`${baseUrl}/echo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hello: 'direct' }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.redirected, false);
    const reader = res.body.getReader();
    const chunks = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
    reader.releaseLock();
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(parsed.ok, true);
    assert.equal(JSON.parse(parsed.echo).hello, 'direct');

    // 2. Redirect is rejected cleanly under redirect:'error' (WHATWG Fetch spec)
    await assert.rejects(() => directFetch(`${baseUrl}/redirect`, { redirect: 'error' }), TypeError);

    // 3. AbortSignal cancels slow request cleanly
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(() => directFetch(`${baseUrl}/slow`, { signal: ac.signal }), { name: 'AbortError' });

    // 4. createControlClient uses directFetch by default and reaches loopback even with poisoned proxy env
    const client = createControlClient({ baseUrl, production: false });
    const siteCfg = await client.getPublicSiteConfig();
    assert.equal(siteCfg.siteName, '定途');
    assert.ok(received.some(r => r.url === '/api/v1/public/site-config'));

    // 5. JS_TYPE_ERROR hardening: malformed init / tuple headers / invalid response header names never crash
    const resNullInit = await directFetch(`${baseUrl}/echo`, null);
    assert.equal(resNullInit.ok, true);
    const resBadHeaderTuple = await directFetch(`${baseUrl}/echo`, {
      method: 'GET',
      headers: [['X-Custom-Valid', '1'], [null, 'ignored'], 'not-a-tuple'],
    });
    assert.equal(resBadHeaderTuple.ok, true);
  } finally {
    for (const k of proxyEnvKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});
