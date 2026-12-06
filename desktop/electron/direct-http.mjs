import http from 'node:http';
import https from 'node:https';

/**
 * Direct HTTP/HTTPS fetch built strictly on node:http / node:https.
 * Completely bypasses inherited HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NODE_USE_ENV_PROXY
 * environment variables and OS system proxies so Dingtu's control plane and signed tunnel
 * bridge never stall behind a third-party proxy (e.g., Clash Verge 127.0.0.1:7897).
 * Never auto-follows redirects (matches `redirect: 'error'` fail-closed contract).
 */
export function directFetch(rawUrl, init = {}) {
  let parsed;
  try {
    parsed = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
  } catch {
    return Promise.reject(new TypeError('Invalid URL'));
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return Promise.reject(new TypeError(`Unsupported protocol: ${parsed.protocol}`));
  }

  const transport = parsed.protocol === 'https:' ? https : http;
  const method = typeof init.method === 'string' && init.method.trim() ? init.method.trim().toUpperCase() : 'GET';
  const reqHeaders = {};
  if (init.headers) {
    if (typeof init.headers.forEach === 'function') {
      init.headers.forEach((value, key) => { reqHeaders[key] = value; });
    } else if (Array.isArray(init.headers)) {
      for (const [key, value] of init.headers) reqHeaders[key] = value;
    } else if (typeof init.headers === 'object') {
      for (const [key, value] of Object.entries(init.headers)) {
        if (value !== undefined) reqHeaders[key] = String(value);
      }
    }
  }

  let bodyBuffer = null;
  if (init.body !== undefined && init.body !== null) {
    if (Buffer.isBuffer(init.body)) {
      bodyBuffer = init.body;
    } else if (init.body instanceof Uint8Array) {
      bodyBuffer = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength);
    } else {
      bodyBuffer = Buffer.from(String(init.body), 'utf8');
    }
    const hasContentLength = Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-length');
    if (!hasContentLength) {
      reqHeaders['Content-Length'] = String(bodyBuffer.byteLength);
    }
  }

  const signal = init.signal;
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const failOnce = err => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      reject(err);
    };

    const req = transport.request(parsed, {
      method,
      headers: reqHeaders,
      agent: false,
    }, res => {
      if (settled) {
        res.resume();
        return;
      }
      settled = true;

      const status = Number(res.statusCode) || 0;
      if (init.redirect === 'error' && status >= 300 && status < 400) {
        res.resume();
        try { req.destroy(); } catch {}
        cleanupAbort();
        reject(new TypeError('Unexpected redirect'));
        return;
      }
      const webHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers || {})) {
        if (Array.isArray(value)) {
          for (const item of value) webHeaders.append(key, String(item));
        } else if (value !== undefined) {
          webHeaders.set(key, String(value));
        }
      }

      let streamClosed = false;
      const bodyStream = new ReadableStream({
        start(controller) {
          const onData = chunk => {
            if (streamClosed) return;
            try {
              controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
            } catch {
              streamClosed = true;
              res.destroy();
            }
          };
          const onEnd = () => {
            if (streamClosed) return;
            streamClosed = true;
            cleanupAbort();
            try { controller.close(); } catch {}
          };
          const onError = err => {
            if (streamClosed) return;
            streamClosed = true;
            cleanupAbort();
            try { controller.error(err); } catch {}
          };
          const onAborted = () => {
            if (streamClosed) return;
            streamClosed = true;
            cleanupAbort();
            try { controller.error(Object.assign(new Error('Response aborted'), { name: 'AbortError' })); } catch {}
          };
          res.on('data', onData);
          res.once('end', onEnd);
          res.once('error', onError);
          res.once('aborted', onAborted);
        },
        cancel() {
          streamClosed = true;
          cleanupAbort();
          try { res.destroy(); } catch {}
          try { req.destroy(); } catch {}
        },
      });

      const readAllBuffer = async () => {
        const reader = bodyStream.getReader();
        const chunks = [];
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            chunks.push(Buffer.from(value));
          }
          return Buffer.concat(chunks);
        } finally {
          reader.releaseLock();
        }
      };

      resolve({
        ok: status >= 200 && status < 300,
        status,
        redirected: false,
        headers: webHeaders,
        body: bodyStream,
        async text() {
          return (await readAllBuffer()).toString('utf8');
        },
        async json() {
          return JSON.parse((await readAllBuffer()).toString('utf8'));
        },
      });
    });

    const onAbort = () => {
      try { req.destroy(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })); } catch {}
      failOnce(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    };
    const cleanupAbort = () => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    };
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.once('error', failOnce);
    if (bodyBuffer && bodyBuffer.byteLength > 0) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}
