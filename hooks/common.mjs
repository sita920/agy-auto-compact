import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const DEFAULT_POLICY = Object.freeze({
  enabled: true,
  mode: 'auto',
  preparePct: 30,
  compactDuePct: 38,
  hardGuardPct: 56,
  maxAbsolutePromptTokens: 200000,
  minCompressibleRatio: 0.20,
  cooldownMs: 600000,
  cooldownDeltaPct: 15,
  minDropPct: 12,
  maxConsecutiveCompactions: 5,
  archiveOnHandoff: false,
  tierPreference: Object.freeze(['tier1a', 'tier1b', 'tier2', 'tier3']),
});

export function getPluginRoot() {
  return resolve(__dirname, '..');
}

export function getAgyDir() {
  return process.env.AGY_DIR || join(os.homedir(), '.gemini', 'antigravity');
}

function cleanEnvPath(val) {
  const s = typeof val === 'string' ? val.trim() : '';
  return s && !s.includes('${') ? s : '';
}

export function getPluginDataDir(override) {
  return (
    cleanEnvPath(override) ||
    cleanEnvPath(process.env.AUTO_COMPACT_PLUGIN_DATA) ||
    cleanEnvPath(process.env.AGY_AUTO_COMPACT_DATA_DIR) ||
    cleanEnvPath(process.env.PLUGIN_DATA) ||
    join(getAgyDir(), 'plugin_data', 'agy-auto-compact')
  );
}

function cloneDefaultPolicy() {
  return {
    ...DEFAULT_POLICY,
    tierPreference: [...DEFAULT_POLICY.tierPreference],
  };
}

function normalizePolicy(raw) {
  const base = cloneDefaultPolicy();
  if (!raw || typeof raw !== 'object') return base;
  const merged = { ...base, ...raw };
  merged.enabled = Boolean(merged.enabled);
  merged.mode = typeof merged.mode === 'string' && merged.mode ? merged.mode : base.mode;
  for (const numKey of [
    'preparePct',
    'compactDuePct',
    'hardGuardPct',
    'maxAbsolutePromptTokens',
    'minCompressibleRatio',
    'cooldownMs',
    'cooldownDeltaPct',
    'minDropPct',
    'maxConsecutiveCompactions',
  ]) {
    const val = Number(merged[numKey]);
    merged[numKey] = Number.isFinite(val) ? val : base[numKey];
  }
  merged.archiveOnHandoff = Boolean(merged.archiveOnHandoff);
  merged.tierPreference = Array.isArray(raw.tierPreference) && raw.tierPreference.length > 0
    ? raw.tierPreference.map((t) => String(t))
    : [...DEFAULT_POLICY.tierPreference];
  return merged;
}

function writeFileAtomic(filePath, content) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, content, 'utf-8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function loadPolicy(pluginDataDir) {
  const dataDir = getPluginDataDir(pluginDataDir);
  const candidates = [
    join(dataDir, 'policy.json'),
    join(dataDir, 'daemon', 'data', 'policy.json'),
  ];
  if (!pluginDataDir) {
    candidates.push(
      join(getAgyDir(), 'plugin_data', 'agy-auto-compact', 'policy.json'),
      join(getAgyDir(), 'sidecar_data', 'agy-auto-compact', 'policy.json'),
      join(getAgyDir(), 'sidecar_data', 'agy-auto-compact', 'daemon', 'data', 'policy.json')
    );
  }
  const existing = [];
  const seen = new Set();
  for (const p of candidates) {
    const key = process.platform === 'win32' ? p.toLowerCase() : p;
    if (seen.has(key) || !existsSync(p)) continue;
    seen.add(key);
    try {
      const st = statSync(p);
      existing.push({ path: p, mtimeMs: Number(st.mtimeMs) || 0 });
    } catch {
      // ignore stat race
    }
  }
  if (existing.length === 0) {
    const defaults = cloneDefaultPolicy();
    try {
      savePolicy(defaults, dataDir);
    } catch {
      // non-fatal if read-only
    }
    return defaults;
  }
  existing.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const item of existing) {
    try {
      const parsed = JSON.parse(readFileSync(item.path, 'utf-8'));
      return normalizePolicy(parsed);
    } catch {
      // fall through to next candidate
    }
  }
  return cloneDefaultPolicy();
}

export function savePolicy(policy, pluginDataDir) {
  const dataDir = getPluginDataDir(pluginDataDir);
  const policyPath = join(dataDir, 'policy.json');
  const normalized = normalizePolicy(policy);
  writeFileAtomic(policyPath, JSON.stringify(normalized, null, 2) + '\n');
  return normalized;
}

export function readStdin() {
  if (process.stdin.isTTY) {
    return Promise.resolve('');
  }
  return new Promise((resolveStr) => {
    let buf = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
    });
    process.stdin.on('end', () => resolveStr(buf));
    process.stdin.on('error', () => resolveStr(''));
  });
}

export function writeJsonOut(obj) {
  process.stdout.write(JSON.stringify(obj ?? {}));
}

export function isSubagentTranscript(artifactDir) {
  if (!artifactDir || typeof artifactDir !== 'string') return false;
  const transcriptPath = join(artifactDir, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(transcriptPath)) return false;
  let fd = -1;
  try {
    fd = openSync(transcriptPath, 'r');
    const buf = Buffer.allocUnsafe(8192);
    const bytesRead = readSync(fd, buf, 0, 8192, 0);
    if (bytesRead <= 0) return false;
    const firstLine = buf.subarray(0, bytesRead).toString('utf-8').split(/\r?\n/)[0] || '';
    if (firstLine.includes('[HY-EXECUTOR]')) return true;
    return (
      /"type"\s*:\s*"SYSTEM_MESSAGE"/.test(firstLine) &&
      /"source"\s*:\s*"SYSTEM"/.test(firstLine) &&
      /sender=[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i.test(firstLine)
    );
  } catch {
    return false;
  } finally {
    if (fd !== -1) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function getStatePath(artifactDir, conversationId) {
  if (artifactDir && typeof artifactDir === 'string') {
    return join(artifactDir, 'scratch', '.auto_compact_state.json');
  }
  const safeId = String(conversationId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return join(getPluginDataDir(), 'states', `${safeId}.json`);
}

function defaultConvState(conversationId = '') {
  return {
    conversationId: String(conversationId || ''),
    lastBand: 'NORMAL',
    hardGuardNotified: false,
    lastHydratedCheckpointSig: '',
    pendingInlineNotice: null,
    handoffBound: false,
    handoffFrom: null,
    updatedAt: 0,
  };
}

export function readConvState(artifactDir, conversationId) {
  const base = defaultConvState(conversationId);
  const statePath = getStatePath(artifactDir, conversationId);
  try {
    if (existsSync(statePath)) {
      const parsed = JSON.parse(readFileSync(statePath, 'utf-8'));
      if (parsed && typeof parsed === 'object') {
        return { ...base, ...parsed };
      }
    }
  } catch {
    // ignore corrupt state
  }
  return base;
}

export function writeConvStateAtomic(artifactDir, conversationId, state) {
  const statePath = getStatePath(artifactDir, conversationId);
  const next = {
    ...defaultConvState(conversationId),
    ...(state && typeof state === 'object' ? state : {}),
    updatedAt: Date.now(),
  };
  writeFileAtomic(statePath, JSON.stringify(next, null, 2) + '\n');
  return next;
}

export function getCapsulePath(artifactDir) {
  if (!artifactDir || typeof artifactDir !== 'string') return '';
  return join(artifactDir, 'scratch', 'compact_capsule.json');
}

export function readCapsule(artifactDir) {
  const capsulePath = getCapsulePath(artifactDir);
  if (!capsulePath || !existsSync(capsulePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(capsulePath, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function scanTranscriptCheckpoints(artifactDir) {
  const empty = { checkpointCount: 0, lastCheckpointStep: 0, checkpointSig: '' };
  if (!artifactDir || typeof artifactDir !== 'string') return empty;
  const transcriptPath = join(artifactDir, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(transcriptPath)) return empty;

  let content = '';
  try {
    content = readFileSync(transcriptPath, 'utf-8');
  } catch {
    return empty;
  }
  if (!content) return empty;

  const lines = content.split(/\r?\n/);
  let checkpointCount = 0;
  let lastCheckpointStep = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (!line.includes('CORTEX_STEP_TYPE_CHECKPOINT') && !line.includes('"CHECKPOINT"')) {
      continue;
    }

    let parsed = null;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = null;
    }

    const isCheckpoint = parsed
      ? parsed.type === 'CHECKPOINT' ||
        parsed.type === 'CORTEX_STEP_TYPE_CHECKPOINT' ||
        parsed.stepType === 'CORTEX_STEP_TYPE_CHECKPOINT' ||
        parsed.step?.type === 'CHECKPOINT' ||
        parsed.step?.type === 'CORTEX_STEP_TYPE_CHECKPOINT'
      : line.includes('CORTEX_STEP_TYPE_CHECKPOINT') || /"type"\s*:\s*"CHECKPOINT"/.test(line);

    if (isCheckpoint) {
      checkpointCount += 1;
      const rawStep = parsed?.step_index ?? parsed?.stepIndex ?? parsed?.step;
      const stepNum = Number(rawStep);
      lastCheckpointStep = Number.isFinite(stepNum) ? stepNum : i;
    }
  }

  return {
    checkpointCount,
    lastCheckpointStep,
    checkpointSig: checkpointCount > 0 ? `${checkpointCount}:${lastCheckpointStep}` : '',
  };
}

export function readDaemonRuntime(pluginDataDir) {
  const dataDir = getPluginDataDir(pluginDataDir);
  const candidates = [
    join(dataDir, 'daemon-runtime.json'),
    join(dataDir, 'daemon', 'data', 'daemon-runtime.json'),
  ];
  if (!pluginDataDir) {
    candidates.push(
      join(getAgyDir(), 'plugin_data', 'agy-auto-compact', 'daemon-runtime.json'),
      join(getAgyDir(), 'sidecar_data', 'agy-auto-compact', 'daemon-runtime.json'),
      join(getAgyDir(), 'sidecar_data', 'agy-auto-compact', 'daemon', 'data', 'daemon-runtime.json')
    );
  }
  for (const runtimePath of candidates) {
    if (!existsSync(runtimePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(runtimePath, 'utf-8'));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // ignore corrupt runtime file
    }
  }
  return null;
}

export function notifyDaemon(endpoint, payload, { timeoutMs = 400, pluginDataDir } = {}) {
  return new Promise((resolveDone) => {
    let runtime = null;
    try {
      runtime = readDaemonRuntime(pluginDataDir);
    } catch {
      runtime = null;
    }
    if (!runtime) {
      resolveDone({ ok: false, reason: 'no_daemon_runtime' });
      return;
    }

    let host = '127.0.0.1';
    let port = Number(runtime.port || 0);
    let basePath = '';

    const rawUrl = runtime.url || runtime.baseUrl || '';
    if (typeof rawUrl === 'string' && rawUrl) {
      try {
        const parsed = new URL(rawUrl);
        host = parsed.hostname || host;
        port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
        basePath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
      } catch {
        // fallback to port field
      }
    } else if (typeof runtime.host === 'string' && runtime.host) {
      host = runtime.host;
    }

    if (!Number.isFinite(port) || port <= 0) {
      resolveDone({ ok: false, reason: 'invalid_port' });
      return;
    }

    const normEndpoint = String(endpoint || '/').startsWith('/') ? String(endpoint) : `/${endpoint}`;
    const fullPath = `${basePath}${normEndpoint}`;
    const bodyStr = JSON.stringify(payload ?? {});
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(bodyStr, 'utf-8'),
    };
    if (typeof runtime.token === 'string' && runtime.token) {
      headers['x-daemon-token'] = runtime.token;
    }

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolveDone(result);
    };

    try {
      const req = http.request(
        {
          host,
          port,
          path: fullPath,
          method: 'POST',
          headers,
        },
        (res) => {
          res.resume();
          res.on('end', () => finish({ ok: true, status: res.statusCode || 0 }));
        }
      );

      req.setTimeout(timeoutMs, () => {
        try {
          req.destroy();
        } catch {
          // ignore
        }
        finish({ ok: false, reason: 'timeout' });
      });

      req.on('error', (err) => {
        finish({ ok: false, reason: err?.message || 'request_error' });
      });

      req.write(bodyStr);
      req.end();
    } catch (err) {
      finish({ ok: false, reason: err?.message || 'spawn_error' });
    }
  });
}

function normalizeListItems(arr, limit = 6) {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item) => {
      if (typeof item === 'string') return item.trim();
      if (item && typeof item === 'object') {
        return String(item.fact || item.text || item.summary || item.path || item.title || '').trim();
      }
      return '';
    })
    .filter(Boolean)
    .slice(0, limit);
}

export function formatHydrateText(capsule) {
  if (!capsule || typeof capsule !== 'object') {
    return '[AUTO-COMPACT HYDRATE] Context checkpoint detected. Call compact_status if you need policy or capsule details.';
  }

  const lines = ['[AUTO-COMPACT HYDRATE] Restored working capsule after context compaction:'];
  const goal = capsule.goal || capsule.objective || capsule.task || '';
  if (goal) lines.push(`- Goal: ${String(goal).trim()}`);

  const summary = capsule.summary || capsule.contextSummary || capsule.stateSummary || '';
  if (summary) lines.push(`- Summary: ${String(summary).trim()}`);

  const facts = normalizeListItems(
    capsule.pinnedFacts || capsule.decisions || capsule.constraints || capsule.facts,
    8
  );
  if (facts.length > 0) {
    lines.push('- Pinned Facts / Decisions:');
    for (const f of facts) lines.push(`  • ${f}`);
  }

  const files = normalizeListItems(
    capsule.activeFiles || capsule.modifiedFiles || capsule.files,
    8
  );
  if (files.length > 0) {
    lines.push(`- Active Files: ${files.join(', ')}`);
  }

  const intents = normalizeListItems(capsule.recentUserIntents, 3);
  if (intents.length > 0) {
    lines.push(`- Recent Intents: ${intents.join(' | ')}`);
  }

  const wtStatus = normalizeListItems(capsule.workspaceTruth?.statusShort, 6);
  if (wtStatus.length > 0) {
    lines.push(`- Workspace Status: ${wtStatus.join(', ')}`);
  }

  const errors = normalizeListItems(capsule.recentErrorsAndConstraints, 4);
  if (errors.length > 0) {
    lines.push(`- Recent Errors: ${errors.join(' | ')}`);
  }

  const next = capsule.currentStep || capsule.nextAction || '';
  const nextList = normalizeListItems(capsule.nextSteps || capsule.pendingTasks, 5);
  if (next) {
    lines.push(`- Next: ${String(next).trim()}`);
  } else if (nextList.length > 0) {
    lines.push(`- Next Steps: ${nextList.join(' | ')}`);
  }

  const text = lines.join('\n');
  return text.length > 1800 ? `${text.slice(0, 1797)}...` : text;
}

export function readCliStatusSnapshot(conversationId, { maxAgeMs = 15000, agyDir } = {}) {
  const baseAgy = agyDir || getAgyDir();
  const snapPath = join(baseAgy, 'sidecar_data', 'agy-monitor', 'panel', 'data', 'cli-status-snapshot.json');
  if (!existsSync(snapPath)) return null;

  try {
    const snap = JSON.parse(readFileSync(snapPath, 'utf-8'));
    if (!snap || typeof snap !== 'object') return null;

    const updatedAtMs = Number(snap.updatedAtMs || 0);
    const now = Date.now();
    if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0 || now - updatedAtMs > maxAgeMs) {
      return null;
    }

    const ac = snap.activeConversation && typeof snap.activeConversation === 'object'
      ? snap.activeConversation
      : null;
    if (!ac) return null;

    const snapCid = String(ac.cascadeId || ac.conversationId || '').trim().toLowerCase();
    const targetCid = String(conversationId || '').trim().toLowerCase();
    if (targetCid && snapCid && snapCid !== targetCid) {
      return null;
    }
    if (targetCid && !snapCid) {
      return null;
    }

    const usedPct = Number(ac.usedPct);
    const promptTokens = Number(ac.latestPromptTokens ?? ac.promptTokens ?? ac.totalTokens ?? 0);
    return {
      usedPct: Number.isFinite(usedPct) ? usedPct : null,
      promptTokens: Number.isFinite(promptTokens) ? promptTokens : 0,
      totalTokens: Number.isFinite(Number(ac.totalTokens)) ? Number(ac.totalTokens) : 0,
      cascadeId: snapCid,
      updatedAtMs,
      source: 'cli-status-snapshot',
    };
  } catch {
    return null;
  }
}

export function isMainModule(metaUrl, argv1) {
  if (!argv1) return false;
  const target = resolve(argv1);
  const self = resolve(fileURLToPath(metaUrl));
  if (process.platform === 'win32') {
    return target.toLowerCase() === self.toLowerCase();
  }
  return target === self;
}
