import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { formatHydrateMessage } from './capsule-builder.mjs';
import { DEFAULT_POLICY } from './policy-engine.mjs';

export function resolvePluginDataDir({ homeDir = osHomedirFallback(), env = process.env } = {}) {
  const explicit = String(
    env?.AUTO_COMPACT_PLUGIN_DATA || env?.AGY_AUTO_COMPACT_DATA_DIR || env?.PLUGIN_DATA || ''
  ).trim();
  if (explicit && !explicit.includes('${')) return explicit;
  return join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'agy-auto-compact');
}

function osHomedirFallback() {
  return homedir();
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  if (n === process.pid) return true;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readLiveHubDaemons(homeDir) {
  const candidates = [];
  const daemonDirs = [
    join(homeDir, '.gemini', 'antigravity', 'daemon'),
    join(homeDir, '.gemini', 'antigravity-cli', 'daemon'),
  ];

  for (const dir of daemonDirs) {
    if (!existsSync(dir)) continue;
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^hub_.*\.json$/i.test(name)) continue;
      const fullPath = join(dir, name);
      try {
        const st = statSync(fullPath);
        const parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
        const pid = Number(parsed?.pid) || 0;
        if (pid > 0 && !isPidAlive(pid)) continue;
        const csrfToken = String(parsed?.csrfToken || parsed?.csrf_token || '').trim();
        const port = Number(parsed?.httpPort || parsed?.port || parsed?.httpsPort) || 0;
        if (!csrfToken || port <= 0 || port > 65535) continue;
        candidates.push({
          pid,
          port,
          lsAddress: `127.0.0.1:${port}`,
          csrfToken,
          mtimeMs: Number(st.mtimeMs) || 0,
        });
      } catch {
        // Ignore transient/corrupt hub file
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.pid - a.pid);
  return candidates;
}

function readDevToolsActivePort({ homeDir, appDataDir, fallbackToProcessAppData = true }) {
  const candidates = [];
  if (appDataDir) {
    candidates.push(join(appDataDir, 'Antigravity', 'DevToolsActivePort'));
  }
  if (
    fallbackToProcessAppData &&
    process.platform === 'win32' &&
    process.env.APPDATA &&
    process.env.APPDATA !== appDataDir
  ) {
    candidates.push(join(process.env.APPDATA, 'Antigravity', 'DevToolsActivePort'));
  }
  if (process.platform === 'darwin') {
    candidates.push(join(homeDir, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'));
  }
  candidates.push(join(homeDir, '.config', 'Antigravity', 'DevToolsActivePort'));

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const port = Number(lines[0]);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        return { port, wsPath: lines[1] || '' };
      }
    } catch {
      // Ignore unreadable port file
    }
  }
  return { port: null, wsPath: '' };
}

/**
 * Probe available compaction execution tiers from LS daemon files, env vars, and DevToolsActivePort.
 */
export async function probeChannels({
  homeDir = homedir(),
  appDataDir,
  env = process.env,
  fetchImpl = globalThis.fetch,
  verifyLive = false,
} = {}) {
  let lsAddress = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  let csrfToken = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();

  if (!lsAddress || !csrfToken) {
    const hubs = readLiveHubDaemons(homeDir);
    if (hubs.length > 0) {
      if (!lsAddress) lsAddress = hubs[0].lsAddress;
      if (!csrfToken) csrfToken = hubs[0].csrfToken;
    }
  }

  const effectiveAppDataDir = appDataDir !== undefined ? appDataDir : (env?.APPDATA ?? process.env.APPDATA);
  const { port: devToolsPort } = readDevToolsActivePort({
    homeDir,
    appDataDir: effectiveAppDataDir,
    fallbackToProcessAppData: appDataDir === undefined && !Object.prototype.hasOwnProperty.call(env || {}, 'APPDATA'),
  });
  let tier1bAvailable = Number.isInteger(devToolsPort) && devToolsPort > 0;

  if (tier1bAvailable && (verifyLive || fetchImpl !== globalThis.fetch) && typeof fetchImpl === 'function') {
    try {
      const res = await fetchImpl(`http://127.0.0.1:${devToolsPort}/json/version`, {
        signal: AbortSignal.timeout(1000),
      });
      tier1bAvailable = Boolean(res?.ok);
    } catch {
      tier1bAvailable = false;
    }
  }

  const csrfTokenPresent = Boolean(csrfToken);
  const tier2Available = Boolean(lsAddress && csrfTokenPresent);

  return {
    tier1aAvailable: false,
    tier1bAvailable,
    tier2Available,
    devToolsPort: devToolsPort || null,
    lsAddress: lsAddress || null,
    csrfTokenPresent,
  };
}

/**
 * Atomic exclusive file mutex lock with stale TTL and dead-PID cleanup.
 */
export function acquireCdpLock(lockPath, ttlMs = 30000) {
  if (!lockPath) return false;
  mkdirSync(dirname(lockPath), { recursive: true });
  const payload = JSON.stringify({ pid: process.pid, createdAtMs: Date.now() });

  for (let attempt = 0; attempt < 2; attempt++) {
    let fd = null;
    try {
      fd = openSync(lockPath, 'wx');
      writeFileSync(fd, payload, 'utf8');
      closeSync(fd);
      return true;
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close error
        }
      }
      if (err?.code !== 'EEXIST') return false;

      let stale = false;
      try {
        const raw = JSON.parse(readFileSync(lockPath, 'utf8'));
        const ageMs = Date.now() - (Number(raw?.createdAtMs) || 0);
        const holderPid = Number(raw?.pid) || 0;
        if (ageMs >= ttlMs || ageMs < -60000 || (holderPid > 0 && !isPidAlive(holderPid))) {
          stale = true;
        }
      } catch {
        stale = true;
      }

      if (!stale) return false;
      try {
        unlinkSync(lockPath);
      } catch {
        return false;
      }
    }
  }
  return false;
}

export function releaseCdpLock(lockPath) {
  if (!lockPath || !existsSync(lockPath)) return false;
  try {
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

async function callLsJson(lsAddress, csrfToken, method, body, fetchImpl) {
  const res = await fetchImpl(`http://${lsAddress}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrfToken,
    },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { ok: res.ok, status: res.status, data };
}

function createWebSocketCdpSession(wsUrl, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const WsCtor = globalThis.WebSocket;
    if (typeof WsCtor !== 'function') {
      reject(new Error('globalThis.WebSocket unavailable'));
      return;
    }

    const ws = new WsCtor(wsUrl);
    let nextId = 1;
    const pending = new Map();
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { ws.close(); } catch {}
        reject(new Error('CDP WebSocket connect timeout'));
      }
    }, timeoutMs);

    ws.addEventListener('open', () => {
      settled = true;
      clearTimeout(timer);
      resolve({
        send(method, params = {}) {
          const id = nextId++;
          return new Promise((res, rej) => {
            const cmdTimer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP command timeout: ${method}`));
            }, timeoutMs);
            pending.set(id, { resolve: res, reject: rej, timer: cmdTimer });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        async evaluate(expression) {
          const result = await this.send('Runtime.evaluate', {
            expression,
            awaitPromise: true,
            returnByValue: true,
          });
          if (result?.exceptionDetails) {
            throw new Error(result.exceptionDetails.text || 'CDP evaluate exception');
          }
          return result?.result?.value;
        },
        close() {
          try { ws.close(); } catch {}
        },
      });
    });

    ws.addEventListener('message', (evt) => {
      let msg;
      try {
        msg = JSON.parse(evt.data);
      } catch {
        return;
      }
      if (!msg.id || !pending.has(msg.id)) return;
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
      else entry.resolve(msg.result);
    });

    ws.addEventListener('error', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error('CDP WebSocket error'));
      }
    });

    ws.addEventListener('close', () => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error('CDP WebSocket closed'));
      }
      pending.clear();
    });
  });
}

const INSPECT_COMPOSER_SCRIPT = `(() => {
  const selectors = [
    '[data-testid="agent-input-box"] [data-lexical-editor="true"]',
    '[contenteditable="true"]',
    'textarea'
  ];
  for (const sel of selectors) {
    const nodes = Array.from(document.querySelectorAll(sel));
    for (const el of nodes) {
      const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 1, height: 1 };
      if (rect.width === 0 && rect.height === 0) continue;
      const text = ('value' in el && typeof el.value === 'string') ? el.value : (el.innerText || el.textContent || '');
      if (text.trim().length > 0) {
        return { found: true, selector: sel, nonEmpty: true, textLength: text.trim().length };
      }
      return { found: true, selector: sel, nonEmpty: false, textLength: 0 };
    }
  }
  return { found: false, selector: null, nonEmpty: false, textLength: 0 };
})()`;

function buildFocusAndVerifyEmptyScript(selector) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, reason: 'composer_missing' };
    const current = ('value' in el && typeof el.value === 'string') ? el.value : (el.innerText || el.textContent || '');
    if (current.replace(/\\u200B/g, '').trim().length > 0) return { ok: false, reason: 'composer_not_empty' };
    try { window.__agPrismStrictInputFocus?.allowReturnFocus?.(document, el, 800); } catch {}
    el.focus();
    try {
      if (!('value' in el && typeof el.value === 'string')) {
        const sel = window.getSelection?.();
        const range = sel && document.createRange?.();
        if (range) {
          range.selectNodeContents(el);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    } catch {}
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    return {
      ok: true,
      cx: Math.round(rect.left + Math.max(4, rect.width / 2)),
      cy: Math.round(rect.top + Math.max(4, rect.height / 2)),
      hasRect: rect.width > 0 && rect.height > 0,
    };
  })()`;
}

function buildVerifyOrFallbackInsertScript(selector) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, reason: 'composer_missing' };
    const readTxt = () => (('value' in el && typeof el.value === 'string') ? el.value : (el.innerText || el.textContent || '')).replace(/\\u200B/g, '').trim();
    if (readTxt().toLowerCase().includes('compact')) return { ok: true, inserted: true, via: 'cdp' };
    try { window.__agPrismStrictInputFocus?.allowReturnFocus?.(document, el, 800); } catch {}
    el.focus();
    if ('value' in el && typeof el.value === 'string') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) setter.call(el, '/compact');
      else el.value = '/compact';
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '/compact' }));
    } else {
      try {
        const sel = window.getSelection?.();
        const range = sel && document.createRange?.();
        if (range) {
          range.selectNodeContents(el);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } catch {}
      // Lexical handles beforeinput(insertText) reliably even when unfocused
      try {
        el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: '/compact' }));
      } catch {}
      if (!readTxt().toLowerCase().includes('compact')) {
        try { document.execCommand('insertText', false, '/compact'); } catch {}
      }
      if (!readTxt().toLowerCase().includes('compact')) {
        try {
          const dt = new DataTransfer();
          dt.setData('text/plain', '/compact');
          el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
        } catch {}
      }
    }
    const after = readTxt().toLowerCase();
    return after.includes('compact')
      ? { ok: true, inserted: true, via: 'beforeinput' }
      : { ok: false, reason: 'insert_failed', text: after };
  })()`;
}

const CLICK_TYPEAHEAD_COMPACT_SCRIPT = `(() => {
  const items = Array.from(document.querySelectorAll('[id^="typeahead-item-"][role="option"], [role="listbox"] [role="option"], [data-testid="slash-command-menu"] [role="option"], [id^="typeahead-item-"]'));
  for (const item of items) {
    if (item.getAttribute('aria-disabled') === 'true') continue;
    const rect = item.getBoundingClientRect ? item.getBoundingClientRect() : { width: 1, height: 1 };
    if (rect.width === 0 && rect.height === 0) continue;
    const labelEl = item.querySelector('[data-testid="menu-option-label"]');
    const labelTxt = (labelEl ? labelEl.textContent : (item.innerText || item.textContent || '')).trim().toLowerCase();
    if (labelTxt === 'compact' || labelTxt === '/compact' || labelTxt.includes('/compact') || labelTxt.includes('compact')) {
      (labelEl || item).click();
      return { clicked: true, matched: 'compact' };
    }
  }
  return { clicked: false, count: items.length };
})()`;

const CLICK_SEND_BUTTON_SCRIPT = `(() => {
  const selectors = [
    '[data-testid="input-send-button"]',
    '[data-testid="send-button"]',
    '[data-testid="agent-input-box"] button[type="submit"]',
    'button[aria-label*="Send" i]',
    'button[type="submit"]'
  ];
  for (const sel of selectors) {
    const btn = document.querySelector(sel);
    if (!btn) continue;
    const rect = btn.getBoundingClientRect ? btn.getBoundingClientRect() : { width: 0, height: 0 };
    if (rect.width === 0 && rect.height === 0) continue;
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.hasAttribute('disabled')) continue;
    btn.click();
    return { clicked: true, selector: sel };
  }
  return { clicked: false };
})()`;

async function dispatchCdpEnter(session) {
  await session.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
  await session.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
}

function buildBackgroundIframeCompactScript(conversationId) {
  const safePath = `/c/${encodeURIComponent(conversationId)}`;
  return `(async () => {
    const prevActive = document.activeElement;
    const existing = document.getElementById('__agy_auto_compact_bg_frame__');
    if (existing) {
      try { existing.remove(); } catch {}
    }
    const frame = document.createElement('iframe');
    frame.id = '__agy_auto_compact_bg_frame__';
    frame.src = ${JSON.stringify(safePath)};
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;left:-10000px;top:-10000px;width:960px;height:640px;opacity:0;pointer-events:none;border:0;';
    document.body.appendChild(frame);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      const selectors = [
        '[data-testid="agent-input-box"] [data-lexical-editor="true"]',
        '[contenteditable="true"]',
        'textarea'
      ];
      let ed = null;
      let doc = null;
      const mountDeadline = Date.now() + 8000;
      while (Date.now() < mountDeadline) {
        try {
          doc = frame.contentDocument;
          if (doc) {
            for (const sel of selectors) {
              const cand = doc.querySelector(sel);
              if (cand) { ed = cand; break; }
            }
            if (ed) break;
          }
        } catch {}
        await sleep(200);
      }
      if (!ed || !doc) {
        return { ok: false, reason: 'bg_iframe_mount_timeout' };
      }

      const currentText = ('value' in ed && typeof ed.value === 'string')
        ? ed.value
        : (ed.innerText || ed.textContent || '');
      if (currentText.trim().length > 0) {
        return { ok: false, reason: 'composer_not_empty' };
      }

      try { frame.contentWindow?.__agPrismStrictInputFocus?.allowReturnFocus?.(doc, ed, 800); } catch {}
      ed.focus();
      if ('value' in ed && typeof ed.value === 'string') {
        const proto = frame.contentWindow?.HTMLTextAreaElement?.prototype || HTMLTextAreaElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(ed, '/compact');
        else ed.value = '/compact';
        ed.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '/compact' }));
      } else {
        const win = frame.contentWindow || window;
        try {
          const sel = win.getSelection?.() || doc.getSelection?.();
          const range = sel && doc.createRange?.();
          if (range) {
            range.selectNodeContents(ed);
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        } catch {}
        const readEd = () => (ed.innerText || ed.textContent || '').replace(/\\u200B/g, '').trim().toLowerCase();
        // Lexical consumes beforeinput(insertText) cleanly inside offscreen/unfocused iframes
        try {
          const InpEv = win.InputEvent || InputEvent;
          ed.dispatchEvent(new InpEv('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: '/compact' }));
        } catch {}
        await sleep(100);
        if (!readEd().includes('compact')) {
          try { doc.execCommand('insertText', false, '/compact'); } catch {}
          await sleep(100);
        }
        if (!readEd().includes('compact')) {
          try {
            const DT = win.DataTransfer || DataTransfer;
            const ClipEv = win.ClipboardEvent || ClipboardEvent;
            const dt = new DT();
            dt.setData('text/plain', '/compact');
            ed.dispatchEvent(new ClipEv('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
          } catch {}
          await sleep(100);
        }
      }

      const afterInsert = (('value' in ed && typeof ed.value === 'string') ? ed.value : (ed.innerText || ed.textContent || '')).replace(/\u200B/g, '').trim().toLowerCase();
      if (!afterInsert.includes('compact')) {
        return { ok: false, reason: 'insert_failed' };
      }

      let typeaheadClicked = false;
      const taDeadline = Date.now() + 1000;
      while (Date.now() < taDeadline) {
        const items = Array.from(doc.querySelectorAll('[id^="typeahead-item-"][role="option"], [role="listbox"] [role="option"], [data-testid="slash-command-menu"] [role="option"], [id^="typeahead-item-"]'));
        for (const item of items) {
          if (item.getAttribute('aria-disabled') === 'true') continue;
          const labelEl = item.querySelector('[data-testid="menu-option-label"]');
          const lbl = (labelEl ? labelEl.textContent : (item.innerText || item.textContent || '')).trim().toLowerCase();
          if (lbl === 'compact' || lbl === '/compact' || lbl.includes('compact')) {
            (labelEl || item).click();
            typeaheadClicked = true;
            await sleep(200);
            break;
          }
        }
        if (typeaheadClicked) break;
        await sleep(100);
      }

      let sendClicked = false;
      const btnSelectors = [
        '[data-testid="input-send-button"]',
        '[data-testid="send-button"]',
        '[data-testid="agent-input-box"] button[type="submit"]',
        'button[aria-label*="Send" i]',
        'button[type="submit"]'
      ];
      const sendDeadline = Date.now() + 600;
      while (Date.now() < sendDeadline) {
        for (const sel of btnSelectors) {
          const btn = doc.querySelector(sel);
          if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
            btn.click();
            sendClicked = true;
            break;
          }
        }
        if (sendClicked) break;
        await sleep(100);
      }

      if (!sendClicked) {
        const EvCtor = frame.contentWindow?.KeyboardEvent || KeyboardEvent;
        ed.dispatchEvent(new EvCtor('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
        ed.dispatchEvent(new EvCtor('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      }

      await sleep(800);
      return { ok: true, method: 'bg_iframe', typeaheadClicked, sendClicked };
    } finally {
      try { frame.remove(); } catch {}
      try { if (prevActive && typeof prevActive.focus === 'function') prevActive.focus(); } catch {}
    }
  })()`;
}

function buildSubmitCompactScript(selector) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, reason: 'composer_missing' };
    el.focus();
    const current = ('value' in el && typeof el.value === 'string') ? el.value : (el.innerText || el.textContent || '');
    if (current.trim().length > 0) return { ok: false, reason: 'composer_not_empty' };
    if ('value' in el && typeof el.value === 'string') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) setter.call(el, '/compact');
      else el.value = '/compact';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      document.execCommand('insertText', false, '/compact');
    }
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    return { ok: true };
  })()`;
}

/**
 * Tier 1B CDP `/compact` injector with file lock, RUN_STATE_IDLE guard, and non-empty composer protection.
 */
export async function executeTier1bCdp({
  conversationId,
  devToolsPort,
  cdpImpl,
  lockPath,
  getRunState,
  pollCheckpoint,
  env = process.env,
  homeDir = homedir(),
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  idleWaitMs,
  idlePollIntervalMs = 400,
  checkpointPollIntervalMs = 500,
} = {}) {
  const resolvedLockPath = lockPath || join(resolvePluginDataDir({ homeDir, env }), 'cdp.lock');
  if (!acquireCdpLock(resolvedLockPath)) {
    return { ok: false, tier: 'tier1b', skippedReason: 'cdp_lock_busy' };
  }

  let session = null;
  try {
    // Guard 1: Conversation must be RUN_STATE_IDLE (short-poll when waiting for Stop hook to unwind)
    const effectiveIdleWaitMs =
      idleWaitMs !== undefined
        ? Math.max(0, Number(idleWaitMs) || 0)
        : typeof getRunState === 'function'
          ? 0
          : 8000;
    const pollStepMs = Math.max(10, Number(idlePollIntervalMs) || 400);

    let lsAddr = '';
    let csrf = '';
    if (typeof getRunState !== 'function') {
      const probed = await probeChannels({ homeDir, env, fetchImpl });
      lsAddr = probed.lsAddress || '';
      csrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim() || readLiveHubDaemons(homeDir)[0]?.csrfToken || '';
    }

    const readRunStateOnce = async () => {
      if (typeof getRunState === 'function') {
        return String((await getRunState(conversationId)) || '');
      }
      if (lsAddr && csrf && conversationId) {
        try {
          const resp = await callLsJson(lsAddr, csrf, 'GetConversation', { conversationId }, fetchImpl);
          return String(resp?.data?.state?.runState || '');
        } catch {
          return '';
        }
      }
      return '';
    };

    const idleDeadline = Date.now() + effectiveIdleWaitMs;
    let runState = await readRunStateOnce();
    while (runState !== 'RUN_STATE_IDLE' && Date.now() < idleDeadline) {
      await new Promise((r) => setTimeout(r, Math.min(pollStepMs, Math.max(10, idleDeadline - Date.now()))));
      runState = await readRunStateOnce();
    }

    if (runState !== 'RUN_STATE_IDLE') {
      return { ok: false, tier: 'tier1b', skippedReason: runState ? 'not_idle' : 'run_state_unknown', runState };
    }

    // Guard 2: Connect CDP or injected cdpImpl
    let useBackgroundIframe = false;
    if (cdpImpl) {
      session = typeof cdpImpl === 'function'
        ? await cdpImpl({ conversationId, devToolsPort })
        : cdpImpl;
    } else {
      if (!devToolsPort) {
        return { ok: false, tier: 'tier1b', skippedReason: 'no_devtools_port' };
      }
      const listRes = await fetchImpl(`http://127.0.0.1:${devToolsPort}/json/list`, {
        signal: AbortSignal.timeout(3500),
      });
      if (!listRes?.ok) {
        return { ok: false, tier: 'tier1b', skippedReason: 'cdp_list_failed' };
      }
      const targets = await listRes.json();
      const pages = Array.isArray(targets)
        ? targets.filter((t) => t?.type === 'page' && t?.webSocketDebuggerUrl && !String(t.url || '').startsWith('devtools://'))
        : [];
      let target = null;
      if (conversationId) {
        target = pages.find(
          (t) => String(t.url || '').includes(conversationId) || String(t.title || '').includes(conversationId)
        );
        if (!target?.webSocketDebuggerUrl) {
          // Conversation is in the background (not the active SPA route).
          // Attach to the same-origin Antigravity host page and submit /compact via an invisible offscreen iframe.
          const hostPage = pages.find((t) => /^https?:\/\/(127\.0\.0\.1|localhost):\d+\//i.test(String(t.url || '')));
          if (!hostPage?.webSocketDebuggerUrl) {
            return { ok: false, tier: 'tier1b', skippedReason: 'target_conversation_not_open' };
          }
          target = hostPage;
          useBackgroundIframe = true;
        }
      } else {
        target =
          pages.find((t) => /workbench|antigravity/i.test(`${t.url || ''} ${t.title || ''}`)) ||
          pages[0];
        if (!target?.webSocketDebuggerUrl) {
          return { ok: false, tier: 'tier1b', skippedReason: 'no_matching_cdp_target' };
        }
      }
      session = await createWebSocketCdpSession(target.webSocketDebuggerUrl, Math.min(timeoutMs, 8000));
    }

    if (useBackgroundIframe) {
      if (typeof session?.evaluate !== 'function') {
        return { ok: false, tier: 'tier1b', skippedReason: 'cdp_session_invalid' };
      }
      const bgRes = await session.evaluate(buildBackgroundIframeCompactScript(conversationId));
      if (!bgRes || bgRes.ok === false) {
        return { ok: false, tier: 'tier1b', skippedReason: bgRes?.reason || 'bg_iframe_failed' };
      }
      let checkpointAdvanced = false;
      if (typeof pollCheckpoint === 'function') {
        const deadline = Date.now() + timeoutMs;
        const cpStepMs = Math.max(50, Number(checkpointPollIntervalMs) || 500);
        while (Date.now() <= deadline) {
          if (await pollCheckpoint()) {
            checkpointAdvanced = true;
            break;
          }
          await new Promise((r) => setTimeout(r, cpStepMs));
        }
      }
      return { ok: true, tier: 'tier1b', mode: 'background_iframe', command: '/compact', checkpointAdvanced };
    }

    // Guard 3: Inspect composer; abort immediately if user has any draft text
    let composerInfo;
    if (typeof session?.inspectComposer === 'function') {
      composerInfo = await session.inspectComposer();
    } else if (typeof session?.evaluate === 'function') {
      composerInfo = await session.evaluate(INSPECT_COMPOSER_SCRIPT);
    } else {
      return { ok: false, tier: 'tier1b', skippedReason: 'cdp_session_invalid' };
    }

    if (composerInfo?.nonEmpty || (typeof composerInfo?.text === 'string' && composerInfo.text.trim().length > 0)) {
      return { ok: false, tier: 'tier1b', skippedReason: 'composer_not_empty' };
    }
    if (composerInfo && composerInfo.found === false) {
      return { ok: false, tier: 'tier1b', skippedReason: 'composer_not_found' };
    }

    // Step 4: Submit /compact (prefer trusted CDP Input.* + mouse focus + strictInputFocus bypass)
    let submitRes;
    if (typeof session?.submitCompact === 'function') {
      submitRes = await session.submitCompact('/compact');
    } else if (typeof session?.send === 'function' && typeof session?.evaluate === 'function') {
      const sel = composerInfo?.selector || '[data-testid="agent-input-box"] [data-lexical-editor="true"]';
      const prep = await session.evaluate(buildFocusAndVerifyEmptyScript(sel));
      if (prep && prep.ok === false) {
        return { ok: false, tier: 'tier1b', skippedReason: prep.reason || 'submit_failed' };
      }
      if (prep?.hasRect) {
        try {
          await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: prep.cx, y: prep.cy, button: 'left', clickCount: 1 });
          await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: prep.cx, y: prep.cy, button: 'left', clickCount: 1 });
        } catch {
          // ignore mouse focus error
        }
      }
      await session.send('Input.insertText', { text: '/compact' });
      await new Promise((r) => setTimeout(r, 150));
      const verified = await session.evaluate(buildVerifyOrFallbackInsertScript(sel));
      if (verified && verified.ok === false) {
        return { ok: false, tier: 'tier1b', skippedReason: verified.reason || 'insert_failed' };
      }
      let ta = { clicked: false };
      for (let i = 0; i < 8; i++) {
        ta = await session.evaluate(CLICK_TYPEAHEAD_COMPACT_SCRIPT);
        if (ta?.clicked) {
          await new Promise((r) => setTimeout(r, 200));
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      let btn = { clicked: false };
      for (let i = 0; i < 6; i++) {
        btn = await session.evaluate(CLICK_SEND_BUTTON_SCRIPT);
        if (btn?.clicked) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!btn?.clicked) {
        await dispatchCdpEnter(session);
      }
      submitRes = { ok: true, method: 'cdp_input', typeaheadClicked: Boolean(ta?.clicked), sendButtonClicked: Boolean(btn?.clicked) };
    } else {
      const sel = composerInfo?.selector || '[data-testid="agent-input-box"] [data-lexical-editor="true"]';
      submitRes = await session.evaluate(buildSubmitCompactScript(sel));
    }

    if (submitRes && submitRes.ok === false) {
      return { ok: false, tier: 'tier1b', skippedReason: submitRes.reason || 'submit_failed' };
    }

    // Poll for checkpoint completion if hook supplied
    let checkpointAdvanced = false;
    if (typeof pollCheckpoint === 'function') {
      const deadline = Date.now() + timeoutMs;
      const cpStepMs = Math.max(50, Number(checkpointPollIntervalMs) || 500);
      while (Date.now() <= deadline) {
        if (await pollCheckpoint()) {
          checkpointAdvanced = true;
          break;
        }
        await new Promise((r) => setTimeout(r, cpStepMs));
      }
    }

    return { ok: true, tier: 'tier1b', command: '/compact', checkpointAdvanced };
  } catch (err) {
    return { ok: false, tier: 'tier1b', error: err?.message || String(err) };
  } finally {
    try {
      await session?.close?.();
    } catch {
      // Ignore close errors
    }
    releaseCdpLock(resolvedLockPath);
  }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

function readWorkflowHubRuntime({ homeDir = homedir(), env = process.env } = {}) {
  const candidates = [];
  const envDataDir = String(env?.GEMINI_WEB_WORKFLOW_DATA_DIR || '').trim();
  if (envDataDir && !envDataDir.includes('${')) {
    candidates.push(join(envDataDir, 'hub-runtime.json'));
  }
  candidates.push(
    join(homeDir, '.gemini', 'config', 'plugins', 'gemini-web-workflow', '.data', 'hub-runtime.json')
  );

  for (const runtimePath of candidates) {
    if (!existsSync(runtimePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(runtimePath, 'utf8'));
      const port = Number(parsed?.port || 0);
      const token = String(parsed?.token || '').trim();
      const pid = Number(parsed?.pid || 0);
      const rawHost = String(parsed?.host || '127.0.0.1').trim();
      const host = /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(rawHost) ? rawHost : '127.0.0.1';
      if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) continue;
      if (pid > 0 && !isPidAlive(pid)) continue;
      return { host, port, token, pid, runtimePath };
    } catch {
      // Ignore corrupt or transient hub-runtime.json
    }
  }
  return null;
}

/**
 * Best-effort in-place rebind of active gemini-web-workflow threads from oldConversationId
 * to newConversationId so Web <-> AGY pairing, inbox, and leases stay intact across Tier 2 handoff.
 */
export async function rebindWorkflowHubThread({
  oldConversationId,
  newConversationId,
  homeDir = homedir(),
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const oldId = String(oldConversationId || '').trim();
  const newId = String(newConversationId || '').trim();
  if (!oldId || !newId || oldId === newId) {
    return { attempted: false, rebound: false, threadIds: [], reason: 'missing_conversation_id' };
  }
  if (typeof fetchImpl !== 'function') {
    return { attempted: false, rebound: false, threadIds: [], reason: 'fetch_unavailable' };
  }

  const runtime = readWorkflowHubRuntime({ homeDir, env });
  if (!runtime) {
    return { attempted: false, rebound: false, threadIds: [], reason: 'hub_not_running' };
  }

  const baseUrl = `http://${runtime.host}:${runtime.port}`;
  const authHeaders = { 'X-Workflow-Token': runtime.token };

  let threadsResp;
  try {
    threadsResp = await fetchImpl(
      `${baseUrl}/api/threads?agyConversationId=${encodeURIComponent(oldId)}`,
      {
        method: 'GET',
        headers: authHeaders,
        signal: AbortSignal.timeout(2500),
      }
    );
  } catch (err) {
    return {
      attempted: true,
      rebound: false,
      threadIds: [],
      reason: err?.message || 'hub_query_failed',
    };
  }

  if (!threadsResp?.ok) {
    return {
      attempted: true,
      rebound: false,
      threadIds: [],
      reason: `hub_query_http_${threadsResp?.status || 0}`,
    };
  }

  let threadsData = null;
  try {
    threadsData = await threadsResp.json();
  } catch {
    return { attempted: true, rebound: false, threadIds: [], reason: 'hub_query_invalid_json' };
  }

  const activeThreads = (Array.isArray(threadsData?.threads) ? threadsData.threads : [])
    .filter(
      (t) =>
        t &&
        String(t.id || '').trim() &&
        String(t.agyConversationId || '').trim() === oldId &&
        String(t.status || 'active').toLowerCase() !== 'completed'
    )
    .sort(
      (a, b) =>
        (Date.parse(b.updatedAt || b.createdAt || '') || 0) -
        (Date.parse(a.updatedAt || a.createdAt || '') || 0)
    );

  if (activeThreads.length === 0) {
    return { attempted: true, rebound: false, threadIds: [], reason: 'no_active_thread' };
  }

  const reboundThreadIds = [];
  let lastError = '';
  for (const thread of activeThreads) {
    try {
      const linkResp = await fetchImpl(`${baseUrl}/api/threads/link-agy`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          threadId: thread.id,
          agyConversationId: newId,
          ...(thread.webChatPath ? { webChatPath: thread.webChatPath } : {}),
          force: true,
        }),
        signal: AbortSignal.timeout(2500),
      });
      if (linkResp?.ok) {
        reboundThreadIds.push(thread.id);
      } else {
        lastError = `hub_link_http_${linkResp?.status || 0}`;
      }
    } catch (err) {
      lastError = err?.message || 'hub_link_failed';
    }
  }

  return {
    attempted: true,
    rebound: reboundThreadIds.length > 0,
    threadIds: reboundThreadIds,
    ...(reboundThreadIds.length === 0 && lastError ? { reason: lastError } : {}),
  };
}

/**
 * Tier 2 seamless handoff: creates continuation conversation with capsule brief and tags old conversation.
 */
export async function executeTier2Handoff({
  conversationId,
  artifactDir = '',
  cwd = '',
  capsule,
  policy = DEFAULT_POLICY,
  title = '',
  model = '',
  projectId = '',
  environmentId = '',
  consecutiveCount = 1,
  env = process.env,
  homeDir = homedir(),
  pluginDataDir,
  fetchImpl = globalThis.fetch,
} = {}) {
  let lsAddress = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  let csrfToken = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddress || !csrfToken) {
    const hubs = readLiveHubDaemons(homeDir);
    if (hubs.length > 0) {
      if (!lsAddress) lsAddress = hubs[0].lsAddress;
      if (!csrfToken) csrfToken = hubs[0].csrfToken;
    }
  }

  if (!lsAddress || !csrfToken) {
    return { ok: false, tier: 'tier2', error: 'ls_unavailable' };
  }

  const oldIdShort = String(conversationId || '').slice(0, 8) || 'session';
  const baseTitle = String(title || '').replace(/\s*\[续\s*#\d+\]\s*$/u, '').trim() || `Session ${oldIdShort}`;
  const nextTitle = `${baseTitle} [续 #${consecutiveCount}]`;
  const handoffBrief = formatHydrateMessage(capsule) || `Continuation from ${conversationId || oldIdShort}.`;

  const createBody = {
    title: nextTitle,
    tags: ['auto-compacted', `from:${oldIdShort}`],
    prompt: [{ text: handoffBrief }],
    ...(projectId ? { projectId } : {}),
    ...(environmentId ? { environmentId } : {}),
    ...(model ? { model } : {}),
  };

  let createResp;
  try {
    createResp = await callLsJson(lsAddress, csrfToken, 'CreateConversation', createBody, fetchImpl);
  } catch (err) {
    return { ok: false, tier: 'tier2', error: err?.message || 'create_conversation_failed' };
  }

  if (!createResp.ok) {
    return { ok: false, tier: 'tier2', status: createResp.status, error: 'create_conversation_rejected' };
  }

  const newConversationId = createResp.data?.conversation?.id || '';

  let updateOk = true;
  if (conversationId) {
    try {
      const updResp = await callLsJson(
        lsAddress,
        csrfToken,
        'UpdateConversation',
        {
          conversationId,
          annotations: {
            tags: ['compacted-handoff'],
            archived: Boolean(policy?.archiveOnHandoff),
          },
        },
        fetchImpl
      );
      updateOk = Boolean(updResp.ok);
    } catch {
      updateOk = false;
    }
  }

  let workflowRebind = { attempted: false, rebound: false, threadIds: [], reason: 'skipped' };
  if (conversationId && newConversationId) {
    try {
      workflowRebind = await rebindWorkflowHubThread({
        oldConversationId: conversationId,
        newConversationId,
        homeDir,
        env,
        fetchImpl,
      });
    } catch (err) {
      workflowRebind = {
        attempted: true,
        rebound: false,
        threadIds: [],
        reason: err?.message || 'rebind_error',
      };
    }
  }

  const dataDir = pluginDataDir || resolvePluginDataDir({ homeDir, env });
  const pendingFile = join(dataDir, 'pending-handoffs.json');
  let pending = [];
  if (existsSync(pendingFile)) {
    try {
      const parsed = JSON.parse(readFileSync(pendingFile, 'utf8'));
      if (Array.isArray(parsed)) pending = parsed;
    } catch {
      pending = [];
    }
  }
  pending.push({
    fromConversationId: conversationId || '',
    toConversationId: newConversationId,
    title: nextTitle,
    cwd,
    artifactDir,
    workflowRebound: Boolean(workflowRebind.rebound),
    workflowThreadIds: workflowRebind.threadIds || [],
    createdAtMs: Date.now(),
  });
  writeJsonAtomic(pendingFile, pending.slice(-50));

  return {
    ok: true,
    tier: 'tier2',
    newConversationId,
    title: nextTitle,
    oldConversationTagged: updateOk,
    workflowRebound: Boolean(workflowRebind.rebound),
    workflowRebind,
    pendingFile,
  };
}

export function buildTier3Notice({ telemetry, capsule, reason = 'manual_assist' } = {}) {
  const pct = Number(telemetry?.usedPct || 0).toFixed(1);
  const tokens = capsule?.estimatedTokens ?? 0;
  const inlineMarkdown =
    `> **AGY Auto Compact (${reason})**: 上下文水位已达 **${pct}%**` +
    (tokens > 0 ? `，状态胶囊已冻结（~${tokens} tokens）` : '') +
    `。请执行 \`/compact\` 或在新对话继续任务。`;
  return {
    ok: true,
    tier: 'tier3',
    reason,
    inlineMarkdown,
  };
}

/**
 * Three-tier compaction orchestrator with automatic fallback and user-draft protection.
 */
export async function executeCompaction({
  conversationId,
  artifactDir = '',
  cwd = '',
  telemetry = {},
  state = {},
  policy = DEFAULT_POLICY,
  capsule,
  title = '',
  model = '',
  projectId = '',
  environmentId = '',
  env = process.env,
  homeDir = homedir(),
  appDataDir,
  pluginDataDir,
  fetchImpl = globalThis.fetch,
  cdpImpl,
  getRunState,
  pollCheckpoint,
  lockPath,
  timeoutMs = 15000,
  idleWaitMs,
  idlePollIntervalMs,
  force = false,
} = {}) {
  const p = { ...DEFAULT_POLICY, ...(policy || {}) };
  const consecutiveCount = (Number(state?.consecutiveCompactions) || 0) + 1;
  const compressibleOk =
    telemetry?.compressibleRatio === null ||
    telemetry?.compressibleRatio === undefined ||
    Number(telemetry.compressibleRatio) >= p.minCompressibleRatio;

  if (p.mode === 'assist') {
    return buildTier3Notice({ telemetry, capsule, reason: 'assist_mode' });
  }

  const forceHandoff =
    p.mode === 'handoff' ||
    (!force && (Number(state?.consecutiveCompactions) || 0) >= p.maxConsecutiveCompactions) ||
    (!force && !compressibleOk);

  if (forceHandoff) {
    const t2 = await executeTier2Handoff({
      conversationId,
      artifactDir,
      cwd,
      capsule,
      policy: p,
      title,
      model,
      projectId,
      environmentId,
      consecutiveCount,
      env,
      homeDir,
      pluginDataDir,
      fetchImpl,
    });
    if (t2.ok) return t2;
    return buildTier3Notice({
      telemetry,
      capsule,
      reason: !compressibleOk ? 'low_compressible_ratio' : 'handoff_ls_unavailable',
    });
  }

  const probe = await probeChannels({ homeDir, appDataDir, env, fetchImpl });

  // Tier 1A hook (reserved; currently false)
  if (probe.tier1aAvailable) {
    // Future native LS compact RPC
  }

  // Tier 1B CDP
  const NO_HANDOFF_SKIP_REASONS = new Set([
    'composer_not_empty',
    'not_idle',
    'run_state_unknown',
    'cdp_lock_busy',
    'composer_not_found',
    'composer_missing',
    'submit_failed',
    'insert_failed',
    'target_conversation_not_open',
    'bg_iframe_mount_timeout',
    'bg_iframe_failed',
  ]);
  if (probe.tier1bAvailable || cdpImpl) {
    const t1b = await executeTier1bCdp({
      conversationId,
      devToolsPort: probe.devToolsPort,
      cdpImpl,
      lockPath,
      getRunState,
      pollCheckpoint,
      env,
      homeDir,
      fetchImpl,
      timeoutMs,
      idleWaitMs,
      idlePollIntervalMs,
    });
    if (NO_HANDOFF_SKIP_REASONS.has(t1b.skippedReason)) {
      // Never silently spawn a Tier 2 handoff conversation when user is typing, session is busy, or DOM submit failed
      return buildTier3Notice({ telemetry, capsule, reason: t1b.skippedReason });
    }
    if (t1b.ok) return t1b;
    if (t1b.error && t1b.skippedReason !== 'target_conversation_not_open' && t1b.skippedReason !== 'no_devtools_port') {
      return buildTier3Notice({ telemetry, capsule, reason: 'tier1b_error' });
    }
  }

  // Tier 2 Handoff fallback
  if (probe.tier2Available) {
    const t2 = await executeTier2Handoff({
      conversationId,
      artifactDir,
      cwd,
      capsule,
      policy: p,
      title,
      model,
      projectId,
      environmentId,
      consecutiveCount,
      env,
      homeDir,
      pluginDataDir,
      fetchImpl,
    });
    if (t2.ok) return t2;
  }

  // Tier 3 zero-token inline notice fallback
  return buildTier3Notice({ telemetry, capsule, reason: 'fallback_notice' });
}
