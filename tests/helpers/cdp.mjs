// A zero-dependency Chrome DevTools Protocol client for the browser tests that need TRUSTED input: a wheel the browser itself
// scrolls the page with, a drag with real pointer capture, a key press. Synthetic events (dispatchEvent) cannot prove that the
// browser's own default action still happens; Input.dispatchMouseEvent / Input.dispatchKeyEvent go through the browser's input
// pipeline like a user's.
//
// Transport: --remote-debugging-pipe. Chrome reads commands on file descriptor 3 and writes replies and events on file
// descriptor 4, each message one JSON object ended by a NUL byte. No WebSocket, no npm package; runs on Node 18.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// macOS Chrome under CPU load sometimes fails to start with this display-link error (BUG-28): an environment launch failure,
// launched again a bounded number of times. Nothing else is retried.
const LAUNCH_ERROR = /CVDisplayLinkCreateWithCGDisplay failed/;
const LAUNCHES = 5;
const COMMAND_TIMEOUT_MS = 30000;

function launchOnce(chrome, extraArgs) {
  const dir = mkdtempSync(join(tmpdir(), 'archmap-cdp-'));
  const args = ['--headless', '--disable-gpu', '--no-sandbox', '--use-mock-keychain', '--no-first-run', '--no-default-browser-check',
    '--disable-smooth-scrolling', `--user-data-dir=${join(dir, 'profile')}`, '--remote-debugging-pipe',
    ...extraArgs, 'about:blank'];
  const proc = spawn(chrome, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  let stderr = '', nextId = 1, buf = Buffer.alloc(0), dead = null;
  const pending = new Map(), listeners = [];
  proc.stderr.on('data', (d) => { stderr += d; });
  const fail = (err) => {
    if (dead) return;
    dead = err;
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
  };
  proc.on('error', (e) => fail(e));
  proc.on('exit', (code, signal) => fail(Object.assign(new Error(`browser exited (${code ?? signal}): ${stderr.slice(0, 300)}`), { code, stderr })));
  const out = proc.stdio[3], inp = proc.stdio[4];
  out.on('error', () => {});
  inp.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (let end = buf.indexOf(0); end >= 0; end = buf.indexOf(0)) {
      const msg = JSON.parse(buf.subarray(0, end).toString('utf8'));
      buf = buf.subarray(end + 1);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject, method, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const l of listeners.slice()) l(msg);
      }
    }
  });
  function send(method, params = {}, sessionId) {
    if (dead) return Promise.reject(dead);
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method}: no reply in ${COMMAND_TIMEOUT_MS} ms`)); }, COMMAND_TIMEOUT_MS);
      pending.set(id, { resolve, reject, method, timer });
      out.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
  }
  function once(method, sessionId) {
    return new Promise((resolve) => {
      const l = (msg) => {
        if (msg.method !== method || (sessionId && msg.sessionId !== sessionId)) return;
        listeners.splice(listeners.indexOf(l), 1);
        resolve(msg.params);
      };
      listeners.push(l);
    });
  }
  const exited = new Promise((r) => { if (proc.exitCode !== null || proc.signalCode !== null) r(); else proc.once('exit', r); });
  async function close() {
    const wait = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });
    try { await Promise.race([send('Browser.close'), wait(2000)]); } catch { /* already gone */ }
    // the profile is removed only once the browser has stopped writing to it
    await Promise.race([exited, wait(5000)]);
    if (proc.exitCode === null && proc.signalCode === null) { proc.kill('SIGKILL'); await Promise.race([exited, wait(2000)]); }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  return { proc, send, once, close, stderr: () => stderr };
}

// Opens `url` in a fresh headless browser at a `width` x `height` CSS px viewport and resolves to a page handle:
//   page.send(method, params)  a command in the page's session
//   page.eval(expr)            Runtime.evaluate, the value returned by value, promises awaited; a thrown error rejects
//   page.mouse(type, x, y, o)  Input.dispatchMouseEvent (type: mouseMoved | mousePressed | mouseReleased | mouseWheel)
//   page.key(key, o)           a keyDown and a keyUp for one key, with its text
//   page.frames(n)             waits n animation frames
//   page.close()               ends the browser and removes its profile
export async function openPage(chrome, url, { width = 1280, height = 800, media } = {}) {
  let lastErr;
  for (let launch = 1; launch <= LAUNCHES; launch++) {
    const b = launchOnce(chrome, [`--window-size=${width},${height}`]);
    try {
      const { targetId } = await b.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await b.send('Target.attachToTarget', { targetId, flatten: true });
      const send = (method, params) => b.send(method, params, sessionId);
      await send('Page.enable');
      await send('Runtime.enable');
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      if (media) await send('Emulation.setEmulatedMedia', { features: media });
      const loaded = b.once('Page.loadEventFired', sessionId);
      await send('Page.navigate', { url });
      await loaded;
      const page = {
        send,
        async eval(expression) {
          const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
          if (r.exceptionDetails) throw new Error(`page threw: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
          return r.result.value;
        },
        mouse(type, x, y, o = {}) {
          const pressing = type === 'mousePressed' || type === 'mouseReleased';
          return send('Input.dispatchMouseEvent', { type, x, y, button: o.button ?? (pressing || o.buttons ? 'left' : 'none'),
            buttons: o.buttons ?? (type === 'mousePressed' ? 1 : 0), clickCount: pressing ? 1 : 0, modifiers: o.modifiers ?? 0,
            ...(type === 'mouseWheel' ? { deltaX: o.deltaX ?? 0, deltaY: o.deltaY ?? 0 } : {}) });
        },
        async key(key, o = {}) {
          const text = key.length === 1 ? key : undefined;
          await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, text, unmodifiedText: text, modifiers: o.modifiers ?? 0, code: o.code, windowsVirtualKeyCode: o.keyCode });
          await send('Input.dispatchKeyEvent', { type: 'keyUp', key, modifiers: o.modifiers ?? 0, code: o.code, windowsVirtualKeyCode: o.keyCode });
        },
        frames(n = 3) { return page.eval(`new Promise(function(r){ var i = ${n}; (function f(){ if (i-- <= 0) r(true); else requestAnimationFrame(f); })(); })`); },
        close: b.close,
      };
      return page;
    } catch (e) {
      lastErr = Object.assign(e, { launches: launch });
      const launchFailure = LAUNCH_ERROR.test(b.stderr());
      await b.close();
      if (!launchFailure) throw lastErr;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw lastErr;
}

// Modifier bits of Input.dispatchMouseEvent / dispatchKeyEvent
export const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
