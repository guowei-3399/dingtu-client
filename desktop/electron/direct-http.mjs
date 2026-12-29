import http from 'node:http';
import https from 'node:https';

function createUnrefKeepAliveAgent(protocol) {
  const AgentCtor = protocol === 'https:' ? https.Agent : http.Agent;
  const agent = new AgentCtor({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: 16,
    maxFreeSockets: 4,
  });
  agent.on('free', socket => {
    try { socket?.unref?.(); } catch {}
  });
  return agent;
}

let sharedHttpKeepAliveAgent = null;
let sharedHttpsKeepAliveAgent = null;
function getKeepAliveAgent(protocol) {
  if (protocol === 'https:') {
    if (!sharedHttpsKeepAliveAgent) sharedHttpsKeepAliveAgent = createUnrefKeepAliveAgent('https:');
    return sharedHttpsKeepAliveAgent;
  }
  if (!sharedHttpKeepAliveAgent) sharedHttpKeepAliveAgent = createUnrefKeepAliveAgent('http:');
  return sharedHttpKeepAliveAgent;
}

/**
 * Direct HTTP/HTTPS fetch built strictly on node:http / node:https.
 * Completely bypasses inherited HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NODE_USE_ENV_PROXY
 * environment variables and OS system proxies so Dingtu's control plane and signed tunnel
 * bridge never stall behind a third-party proxy (e.g., Clash Verge 127.0.0.1:7897).
 * Never auto-follows redirects (matches `redirect: 'error'` fail-closed contract).
 */
export function directFetch(rawUrl, init = {}) {
  const safeInit = init && typeof init === 'object' ? init : {};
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
  const method = typeof safeInit.method === 'string' && safeInit.method.trim() ? safeInit.method.trim().toUpperCase() : 'GET';
  const reqHeaders = {};
  if (safeInit.headers) {
    if (typeof safeInit.headers.forEach === 'function') {
      safeInit.headers.forEach((value, key) => {
        if (typeof key === 'string' && key && value !== undefined) reqHeaders[key] = String(value);
      });
    } else if (Array.isArray(safeInit.headers)) {
      for (const entry of safeInit.headers) {
        if (Array.isArray(entry) && entry.length >= 2 && typeof entry[0] === 'string' && entry[0] && entry[1] !== undefined) {
          reqHeaders[entry[0]] = String(entry[1]);
        }
      }
    } else if (typeof safeInit.headers === 'object') {
      for (const [key, value] of Object.entries(safeInit.headers)) {
        if (value !== undefined) reqHeaders[key] = String(value);
      }
    }
  }

  let bodyBuffer = null;
  if (safeInit.body !== undefined && safeInit.body !== null) {
    if (Buffer.isBuffer(safeInit.body)) {
      bodyBuffer = safeInit.body;
    } else if (safeInit.body instanceof Uint8Array) {
      bodyBuffer = Buffer.from(safeInit.body.buffer, safeInit.body.byteOffset, safeInit.body.byteLength);
    } else {
      bodyBuffer = Buffer.from(String(safeInit.body), 'utf8');
    }
    const hasContentLength = Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-length');
    if (!hasContentLength) {
      reqHeaders['Content-Length'] = String(bodyBuffer.byteLength);
    }
  }

  const signal = safeInit.signal;
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
  }
  const idleTimeoutMs = Number.isFinite(Number(safeInit.idleTimeoutMs)) && Number(safeInit.idleTimeoutMs) > 0
    ? Math.floor(Number(safeInit.idleTimeoutMs))
    : 0;
  const resolvedAgent = safeInit.agent !== undefined
    ? safeInit.agent
    : (safeInit.keepAlive === true ? getKeepAliveAgent(parsed.protocol) : false);

  return new Promise((resolve, reject) => {
    let settled = false;
    let req = null;
    let activeStreamError = null;
    const cleanupAbort = () => {
      try {
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      } catch {}
    };
    const failOnce = err => {
      if (settled) {
        if (typeof activeStreamError === 'function') {
          try { activeStreamError(err); } catch {}
        }
        return;
      }
      settled = true;
      cleanupAbort();
      reject(err);
    };
    const onAbort = () => {
      const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      try { req?.destroy?.(abortErr); } catch {}
      failOnce(abortErr);
    };

    try {
      req = transport.request(parsed, {
        method,
        headers: reqHeaders,
        agent: resolvedAgent,
      }, res => {
        try {
          if (settled || !res) {
            try { res?.resume?.(); } catch {}
            return;
          }
          settled = true;

          const status = Number(res.statusCode) || 0;
          if (safeInit.redirect === 'error' && status >= 300 && status < 400) {
            try { res.resume(); } catch {}
            try { req?.destroy?.(); } catch {}
            cleanupAbort();
            reject(new TypeError('Unexpected redirect'));
            return;
          }
          const webHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers || {})) {
            if (Array.isArray(value)) {
              for (const item of value) {
                if (item === undefined || item === null) continue;
                try { webHeaders.append(key, String(item)); } catch {}
              }
            } else if (value !== undefined && value !== null) {
              try { webHeaders.set(key, String(value)); } catch {}
            }
          }

          let streamClosed = false;
          let idleTimer = null;
          const clearIdleTimer = () => {
            if (idleTimer !== null) {
              clearTimeout(idleTimer);
              idleTimer = null;
            }
          };
          const bodyStream = new ReadableStream({
            start(controller) {
              const failStream = err => {
                if (streamClosed) return;
                streamClosed = true;
                clearIdleTimer();
                cleanupAbort();
                activeStreamError = null;
                try { controller.error(err); } catch {}
              };
              activeStreamError = failStream;
              const armIdleTimer = () => {
                if (!idleTimeoutMs || streamClosed) return;
                clearIdleTimer();
                idleTimer = setTimeout(() => {
                  const timeoutErr = Object.assign(new Error('Response idle timeout'), {
                    name: 'TimeoutError',
                    code: 'ETIMEDOUT',
                  });
                  try { res.destroy(timeoutErr); } catch {}
                  try { req?.destroy?.(timeoutErr); } catch {}
                  failStream(timeoutErr);
                }, idleTimeoutMs);
                idleTimer?.unref?.();
              };
              const onData = chunk => {
                if (streamClosed) return;
                armIdleTimer();
                try {
                  const bytes = chunk instanceof Uint8Array
                    ? chunk
                    : (typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : new Uint8Array(chunk || 0));
                  controller.enqueue(bytes);
                } catch {
                  streamClosed = true;
                  clearIdleTimer();
                  activeStreamError = null;
                  try { res.destroy(); } catch {}
                }
              };
              const onEnd = () => {
                if (streamClosed) return;
                streamClosed = true;
                clearIdleTimer();
                cleanupAbort();
                activeStreamError = null;
                try { controller.close(); } catch {}
              };
              const onError = err => {
                failStream(err);
              };
              const onAborted = () => {
                failStream(Object.assign(new Error('Response aborted'), { name: 'AbortError', code: 'ECONNRESET' }));
              };
              const onClose = () => {
                if (streamClosed) return;
                if (!res.complete) {
                  failStream(Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
                }
              };
              res.on('data', onData);
              res.once('end', onEnd);
              res.on('error', onError);
              res.once('aborted', onAborted);
              res.once('close', onClose);
              armIdleTimer();
            },
            cancel() {
              streamClosed = true;
              clearIdleTimer();
              cleanupAbort();
              activeStreamError = null;
              try { res.destroy(); } catch {}
              try { req?.destroy?.(); } catch {}
            },
          });

          const readAllBuffer = async () => {
            const reader = bodyStream.getReader();
            const chunks = [];
            try {
              for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                if (value !== undefined && value !== null) {
                  chunks.push(Buffer.from(value));
                }
              }
              return Buffer.concat(chunks);
            } finally {
              try { reader.releaseLock(); } catch {}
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
        } catch (err) {
          try { res?.destroy?.(); } catch {}
          try { req?.destroy?.(); } catch {}
          cleanupAbort();
          reject(err);
        }
      });

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (idleTimeoutMs > 0) {
        req.setTimeout(idleTimeoutMs, () => {
          const timeoutErr = Object.assign(new Error('Request idle timeout'), {
            name: 'TimeoutError',
            code: 'ETIMEDOUT',
          });
          try { req?.destroy?.(timeoutErr); } catch {}
          failOnce(timeoutErr);
        });
      }

      req.on('error', failOnce);
      if (bodyBuffer && bodyBuffer.byteLength > 0 && !req.destroyed && req.writable) {
        req.write(bodyBuffer);
      }
      if (!req.destroyed && !req.writableEnded) {
        req.end();
      }
    } catch (err) {
      failOnce(err);
    }
  });
}
