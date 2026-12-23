import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCapsule } from './capsule-builder.mjs';
import {
  buildTier3Notice,
  executeCompaction,
  executeTier2Handoff,
  probeChannels,
  resolvePluginDataDir,
} from './executor.mjs';
import {
  DEFAULT_POLICY,
  evaluatePolicy,
  normalizePolicy,
  recordCompactionOutcome,
} from './policy-engine.mjs';
import { collectTelemetry } from './telemetry.mjs';

const AUX_PANE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>AGY Auto Compact</title>
<style>
  :root { color-scheme: dark; --bg:#0d1117; --card:#161b22; --border:#30363d; --text:#e6edf3; --muted:#8b949e; --ok:#3fb950; --warn:#d29922; --danger:#f85149; --accent:#58a6ff; }
  * { box-sizing: border-box; }
  body { margin:0; padding:12px; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--text); font-size:12px; line-height:1.45; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:8px; padding:10px 12px; margin-bottom:10px; }
  .row { display:flex; align-items:center; justify-content:space-between; gap:8px; }
  .title { font-weight:600; font-size:13px; }
  .badge { padding:2px 8px; border-radius:999px; font-size:11px; font-weight:600; background:#21262d; border:1px solid var(--border); }
  .gauge-track { height:10px; background:#21262d; border-radius:999px; overflow:hidden; margin:8px 0 4px; }
  .gauge-fill { height:100%; background:var(--ok); transition:width .25s ease; }
  .muted { color:var(--muted); font-size:11px; }
  .ch-row { display:grid; grid-template-columns:92px 1fr 56px; align-items:center; gap:6px; margin:3px 0; font-size:11px; }
  .ch-bar-bg { height:6px; background:#21262d; border-radius:4px; overflow:hidden; }
  .ch-bar { height:100%; background:var(--accent); }
  .ch-static { background:#6e7681; }
  .ch-cp { background:#a371f7; }
  .grid2 { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
  label { display:flex; flex-direction:column; gap:3px; font-size:11px; color:var(--muted); }
  input[type="number"], select { background:#0d1117; color:var(--text); border:1px solid var(--border); border-radius:6px; padding:4px 6px; font-size:12px; }
  .checks { display:flex; gap:12px; margin:6px 0; flex-wrap:wrap; }
  .checks label { flex-direction:row; align-items:center; gap:5px; color:var(--text); cursor:pointer; }
  .btns { display:flex; gap:6px; flex-wrap:wrap; margin-top:8px; }
  button { cursor:pointer; border:1px solid var(--border); background:#21262d; color:var(--text); border-radius:6px; padding:5px 10px; font-size:12px; font-weight:500; }
  button.primary { background:#1f6feb; border-color:#388bfd; }
  button.warn { background:#9e6a03; border-color:#d29922; }
  button:disabled { opacity:.5; cursor:not-allowed; }
  pre { margin:6px 0 0; white-space:pre-wrap; word-break:break-word; font-size:11px; color:var(--muted); max-height:130px; overflow:auto; }
</style>
</head>
<body>
  <div class="card">
    <div class="row">
      <span class="title">上下文水位监控</span>
      <span id="bandBadge" class="badge">--</span>
    </div>
    <div class="gauge-track"><div id="gaugeFill" class="gauge-fill" style="width:0%"></div></div>
    <div class="row muted">
      <span id="waterText">0% (0 / 0)</span>
      <span id="compressText">可压缩比: --</span>
    </div>
  </div>

  <div class="card">
    <div class="row" style="margin-bottom:6px">
      <span class="title">10 通道构成</span>
      <span id="sourceText" class="muted">--</span>
    </div>
    <div id="channelsList"></div>
  </div>

  <div class="card">
    <div class="row">
      <span class="title">策略配置与动作</span>
      <span id="msgText" class="muted"></span>
    </div>
    <div class="checks">
      <label><input type="checkbox" id="pEnabled" />启用自动监控</label>
      <label><input type="checkbox" id="pArchive" />交接后归档旧对话</label>
    </div>
    <div class="grid2">
      <label>模式
        <select id="pMode">
          <option value="auto">auto (自动)</option>
          <option value="assist">assist (仅提示)</option>
          <option value="handoff">handoff (直接交接)</option>
        </select>
      </label>
      <label>最小可压缩比<input type="number" id="pRatio" step="0.05" min="0" max="1" /></label>
      <label>准备阈值 (%)<input type="number" id="pPrepare" min="10" max="95" /></label>
      <label>触发阈值 (%)<input type="number" id="pCompact" min="15" max="98" /></label>
      <label>硬保护阈值 (%)<input type="number" id="pHard" min="20" max="99" /></label>
      <label>冷却分钟<input type="number" id="pCooldownMin" min="0" max="120" /></label>
    </div>
    <div class="btns">
      <button id="btnSave">保存策略</button>
      <button id="btnPrepare">冻结胶囊</button>
      <button id="btnCompact" class="primary">立即压缩</button>
      <button id="btnHandoff" class="warn">创建交接</button>
    </div>
  </div>

  <div class="card">
    <div class="row">
      <span class="title">状态胶囊摘要</span>
      <span id="capsuleTok" class="muted">0 tok</span>
    </div>
    <pre id="capsuleBox">尚未冻结状态胶囊</pre>
  </div>

<script>
const $ = (id) => document.getElementById(id);
let currentCid = new URLSearchParams(location.search).get('conversationId') || '';

function setMsg(t) { $('msgText').textContent = t; }

async function api(path, body) {
  const opts = body === undefined
    ? { method: 'GET' }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const r = await fetch(path, opts);
  return r.json();
}

function renderStatus(data) {
  const t = data.telemetry || {};
  const d = data.decision || {};
  const p = data.policy || {};
  if (t.conversationId) currentCid = t.conversationId;

  const pct = Math.max(0, Math.min(100, Number(t.usedPct) || 0));
  $('bandBadge').textContent = d.band || 'NORMAL';
  const fill = $('gaugeFill');
  fill.style.width = pct + '%';
  fill.style.background = pct >= (p.hardGuardPct || 55) ? 'var(--danger)' : pct >= (p.compactDuePct || 35) ? 'var(--warn)' : 'var(--ok)';
  $('waterText').textContent = pct.toFixed(1) + '% (' + (t.promptTokens || 0) + ' / ' + (t.maxContextTokens || 0) + ')';
  $('compressText').textContent = '可压缩比: ' + (t.compressibleRatio === null || t.compressibleRatio === undefined ? '--' : (t.compressibleRatio * 100).toFixed(1) + '%');
  $('sourceText').textContent = (t.source || '--') + ' | cp:' + (t.checkpointCount ?? 0);

  const ch = t.channels || {};
  const maxVal = Math.max(1, ...Object.values(ch).map((v) => Number(v) || 0));
  const staticSet = new Set(['systemPrompt', 'userRules', 'skills', 'systemTools', 'mcpTools']);
  $('channelsList').innerHTML = Object.entries(ch).map(([k, v]) => {
    const val = Number(v) || 0;
    const w = Math.round((val / maxVal) * 100);
    const cls = k === 'checkpoint' ? 'ch-bar ch-cp' : staticSet.has(k) ? 'ch-bar ch-static' : 'ch-bar';
    return '<div class="ch-row"><span>' + k + '</span><div class="ch-bar-bg"><div class="' + cls + '" style="width:' + w + '%"></div></div><span style="text-align:right">' + val + '</span></div>';
  }).join('');

  if (document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'SELECT') {
    $('pEnabled').checked = Boolean(p.enabled);
    $('pArchive').checked = Boolean(p.archiveOnHandoff);
    $('pMode').value = p.mode || 'auto';
    $('pRatio').value = p.minCompressibleRatio ?? 0.35;
    $('pPrepare').value = p.preparePct ?? 28;
    $('pCompact').value = p.compactDuePct ?? 35;
    $('pHard').value = p.hardGuardPct ?? 55;
    $('pCooldownMin').value = Math.round((p.cooldownMs ?? 300000) / 60000);
  }

  if (data.capsule) {
    $('capsuleTok').textContent = (data.capsule.estimatedTokens || 0) + ' tok';
    $('capsuleBox').textContent = JSON.stringify({
      pinnedFacts: data.capsule.pinnedFacts,
      workspaceTruth: data.capsule.workspaceTruth,
      recentUserIntents: data.capsule.recentUserIntents,
      recentErrors: data.capsule.recentErrorsAndConstraints
    }, null, 2);
  }
}

async function refresh() {
  try {
    const q = currentCid ? ('?conversationId=' + encodeURIComponent(currentCid)) : '';
    const data = await api('/api/status' + q);
    if (data.ok) renderStatus(data);
  } catch {}
}

$('btnSave').onclick = async () => {
  const payload = {
    enabled: $('pEnabled').checked,
    archiveOnHandoff: $('pArchive').checked,
    mode: $('pMode').value,
    minCompressibleRatio: Number($('pRatio').value),
    preparePct: Number($('pPrepare').value),
    compactDuePct: Number($('pCompact').value),
    hardGuardPct: Number($('pHard').value),
    cooldownMs: Math.max(0, Number($('pCooldownMin').value)) * 60000,
  };
  const res = await api('/api/policy', payload);
  setMsg(res.ok ? '策略已保存' : '保存失败');
  refresh();
};

$('btnPrepare').onclick = async () => {
  setMsg('冻结中...');
  const res = await api('/api/notify/prepare', { conversationId: currentCid });
  setMsg(res.ok ? '已冻结胶囊' : '冻结失败');
  refresh();
};

$('btnCompact').onclick = async () => {
  setMsg('执行压缩...');
  const res = await api('/api/notify/compact', { conversationId: currentCid, force: true });
  setMsg(res.ok ? ('结果: ' + (res.result?.tier || 'done')) : '压缩失败');
  refresh();
};

$('btnHandoff').onclick = async () => {
  setMsg('创建交接...');
  const res = await api('/api/notify/handoff', { conversationId: currentCid });
  setMsg(res.ok ? ('交接: ' + (res.result?.newConversationId || res.result?.tier || 'done')) : '交接失败');
  refresh();
};

refresh();
setInterval(refresh, 4000);
</script>
</body>
</html>
`;

function writeJsonAtomic(filePath, data) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

function readJsonSafe(filePath, fallback) {
  if (!filePath || !existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function sendJson(res, statusCode, payload) {
  if (!res || res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Payload too large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function resolveActiveSnapshotConversationId(snapshotPath) {
  if (!snapshotPath || !existsSync(snapshotPath)) return '';
  try {
    const snap = JSON.parse(readFileSync(snapshotPath, 'utf8'));
    return String(snap?.activeConversation?.cascadeId || '').trim();
  } catch {
    return '';
  }
}

function mergeArtifactState(artifactDir, state) {
  if (!artifactDir) return state;
  const artState = readJsonSafe(join(artifactDir, 'scratch', '.auto_compact_state.json'), null);
  if (!artState || typeof artState !== 'object') return state;
  if (Array.isArray(artState.pinnedFacts) && artState.pinnedFacts.length > 0) {
    return { ...state, pinnedFacts: artState.pinnedFacts };
  }
  return state;
}

function queueArtifactInlineNotice(artifactDir, conversationId, inlineMarkdown) {
  if (!artifactDir || !inlineMarkdown) return;
  const artStatePath = join(artifactDir, 'scratch', '.auto_compact_state.json');
  const existing = readJsonSafe(artStatePath, {}) || {};
  writeJsonAtomic(artStatePath, {
    ...existing,
    conversationId: conversationId || existing.conversationId || '',
    pendingInlineNotice: inlineMarkdown,
    updatedAt: Date.now(),
  });
}

/**
 * Create the local HTTP daemon server with per-conversation serialized async job queue.
 */
export function createDaemonServer({
  homeDir = homedir(),
  pluginDataDir,
  snapshotPath,
  env = process.env,
} = {}) {
  const dataDir = pluginDataDir || resolvePluginDataDir({ homeDir, env });
  mkdirSync(dataDir, { recursive: true });

  const policyFile = join(dataDir, 'policy.json');
  const stateFile = join(dataDir, 'state.json');
  const defaultSnapshotPath =
    snapshotPath ||
    join(homeDir, '.gemini', 'antigravity', 'sidecar_data', 'agy-monitor', 'panel', 'data', 'cli-status-snapshot.json');

  let policy = normalizePolicy(readJsonSafe(policyFile, {}), DEFAULT_POLICY);
  const convStates = readJsonSafe(stateFile, {});
  const capsules = new Map();
  const jobQueues = new Map();
  const startedAtMs = Date.now();

  function getConvState(cid) {
    const key = cid || '_default';
    if (!convStates[key] || typeof convStates[key] !== 'object') {
      convStates[key] = {};
    }
    return convStates[key];
  }

  function saveState() {
    writeJsonAtomic(stateFile, convStates);
  }

  function enqueueJob(conversationId, taskFn) {
    const key = conversationId || '_default';
    const prev = jobQueues.get(key) || Promise.resolve();
    const next = prev.then(taskFn, taskFn).finally(() => {
      if (jobQueues.get(key) === next) jobQueues.delete(key);
    });
    jobQueues.set(key, next);
    return next;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = reqUrl.pathname;

      if (req.method === 'GET' && pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(AUX_PANE_HTML);
        return;
      }

      if (req.method === 'GET' && pathname === '/preload.js') {
        const sdkPreload = join(homeDir, '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js');
        const js = existsSync(sdkPreload)
          ? readFileSync(sdkPreload, 'utf8')
          : '/* agy-auto-compact preload */\n';
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(js);
        return;
      }

      if (req.method === 'GET' && pathname === '/health') {
        const addr = server.address();
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          port: typeof addr === 'object' && addr ? addr.port : 0,
          startedAtMs,
          uptimeMs: Date.now() - startedAtMs,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/policy') {
        sendJson(res, 200, { ok: true, policy });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/policy') {
        const body = await readJsonBody(req);
        policy = normalizePolicy(body, policy);
        writeJsonAtomic(policyFile, policy);
        sendJson(res, 200, { ok: true, policy });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        const cid =
          String(reqUrl.searchParams.get('conversationId') || '').trim() ||
          resolveActiveSnapshotConversationId(defaultSnapshotPath);
        const artifactDir = String(reqUrl.searchParams.get('artifactDir') || '').trim();
        const state = getConvState(cid);
        const telemetry = collectTelemetry({
          conversationId: cid,
          artifactDir: artifactDir || state.artifactDir || '',
          snapshotPath: defaultSnapshotPath,
        });
        const decision = evaluatePolicy({ telemetry, state, policy });
        const channelsProbe = await probeChannels({ homeDir, env });
        sendJson(res, 200, {
          ok: true,
          telemetry,
          decision,
          policy,
          state,
          channelsProbe,
          capsule: capsules.get(cid || '_default') || null,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/notify/prepare') {
        const body = await readJsonBody(req);
        const cid = String(body.conversationId || '').trim() || resolveActiveSnapshotConversationId(defaultSnapshotPath);
        const result = await enqueueJob(cid, async () => {
          const state = getConvState(cid);
          const artifactDir = String(body.artifactDir || state.artifactDir || '').trim();
          const cwd = String(body.cwd || state.cwd || '').trim();
          if (artifactDir) state.artifactDir = artifactDir;
          if (cwd) state.cwd = cwd;

          const capsule = buildCapsule({
            conversationId: cid,
            artifactDir,
            cwd,
            state: mergeArtifactState(artifactDir, state),
          });
          capsules.set(cid || '_default', capsule);
          state.lastPrepareAtMs = Date.now();
          saveState();

          const telemetry = collectTelemetry({ conversationId: cid, artifactDir, snapshotPath: defaultSnapshotPath });
          const decision = evaluatePolicy({ telemetry, state, policy });
          return { ok: true, capsule, telemetry, decision };
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/notify/compact') {
        const body = await readJsonBody(req);
        const cid = String(body.conversationId || '').trim() || resolveActiveSnapshotConversationId(defaultSnapshotPath);
        const runCompactJob = async () => {
          const state = getConvState(cid);
          const artifactDir = String(body.artifactDir || state.artifactDir || '').trim();
          const cwd = String(body.cwd || state.cwd || '').trim();
          if (artifactDir) state.artifactDir = artifactDir;
          if (cwd) state.cwd = cwd;

          const telemetry = collectTelemetry({ conversationId: cid, artifactDir, snapshotPath: defaultSnapshotPath });
          const decision = evaluatePolicy({ telemetry, state, policy });

          if (!body.force && !decision.shouldCompact) {
            return { ok: true, skipped: true, reason: decision.reason, decision, telemetry };
          }

          const capsule = buildCapsule({
            conversationId: cid,
            artifactDir,
            cwd,
            state: mergeArtifactState(artifactDir, state),
          });
          capsules.set(cid || '_default', capsule);

          const beforeCpSig = telemetry.checkpointSig;
          const beforePct = Number(telemetry.usedPct) || 0;
          let polledAfterTelemetry = null;

          const execRes = await executeCompaction({
            conversationId: cid,
            artifactDir,
            cwd,
            telemetry,
            state,
            policy,
            capsule,
            title: body.title || '',
            model: body.model || '',
            projectId: body.projectId || '',
            environmentId: body.environmentId || '',
            homeDir,
            pluginDataDir: dataDir,
            env,
            force: Boolean(body.force),
            timeoutMs: 30000,
            pollCheckpoint: () => {
              const nextT = collectTelemetry({ conversationId: cid, artifactDir, snapshotPath: defaultSnapshotPath });
              polledAfterTelemetry = nextT;
              const cpAdvanced = Boolean(nextT.checkpointSig && nextT.checkpointSig !== beforeCpSig);
              const pctDropped =
                beforePct > 0 &&
                Number.isFinite(Number(nextT.usedPct)) &&
                beforePct - Number(nextT.usedPct) >= 5;
              return cpAdvanced || pctDropped;
            },
          });

          if (execRes.ok && execRes.tier === 'tier3' && execRes.inlineMarkdown) {
            queueArtifactInlineNotice(artifactDir, cid, execRes.inlineMarkdown);
          }

          if (execRes.ok && (execRes.tier === 'tier1b' || execRes.tier === 'tier1a')) {
            const afterTelemetry =
              polledAfterTelemetry ||
              collectTelemetry({ conversationId: cid, artifactDir, snapshotPath: defaultSnapshotPath });
            const checkpointAdvanced = Boolean(
              afterTelemetry.checkpointSig && afterTelemetry.checkpointSig !== beforeCpSig
            );
            const maxCtx = Number(afterTelemetry.maxContextTokens || telemetry.maxContextTokens) || 0;
            const staticFloor = Number(afterTelemetry.staticFloor || telemetry.staticFloor) || 0;
            const estimatedAfterPct =
              maxCtx > 0 && staticFloor > 0
                ? Number(Math.min(15, Math.max(6, ((staticFloor + 10000) / maxCtx) * 100)).toFixed(2))
                : 8.5;
            convStates[cid || '_default'] = recordCompactionOutcome(state, {
              beforePct: telemetry.usedPct,
              afterPct: afterTelemetry.usedPct,
              checkpointAdvanced,
              estimatedAfterPct,
              policy,
            });
            saveState();
          } else {
            saveState();
          }

          return { ok: true, result: execRes, capsule, decision, telemetry };
        };

        if (body.async === true) {
          // Respond 202 immediately so Stop hook exits and LS transitions to RUN_STATE_IDLE
          sendJson(res, 202, { ok: true, accepted: true, conversationId: cid });
          enqueueJob(cid, runCompactJob).catch(() => {});
          return;
        }

        const result = await enqueueJob(cid, runCompactJob);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/notify/handoff') {
        const body = await readJsonBody(req);
        const cid = String(body.conversationId || '').trim() || resolveActiveSnapshotConversationId(defaultSnapshotPath);
        const result = await enqueueJob(cid, async () => {
          const state = getConvState(cid);
          const artifactDir = String(body.artifactDir || state.artifactDir || '').trim();
          const cwd = String(body.cwd || state.cwd || '').trim();
          if (artifactDir) state.artifactDir = artifactDir;
          if (cwd) state.cwd = cwd;

          const telemetry = collectTelemetry({ conversationId: cid, artifactDir, snapshotPath: defaultSnapshotPath });
          const capsule = buildCapsule({
            conversationId: cid,
            artifactDir,
            cwd,
            state: mergeArtifactState(artifactDir, state),
          });
          capsules.set(cid || '_default', capsule);

          let execRes = await executeTier2Handoff({
            conversationId: cid,
            artifactDir,
            cwd,
            capsule,
            policy,
            title: body.title || '',
            model: body.model || '',
            projectId: body.projectId || '',
            environmentId: body.environmentId || '',
            consecutiveCount: (Number(state.consecutiveCompactions) || 0) + 1,
            env,
            homeDir,
            pluginDataDir: dataDir,
          });
          if (!execRes.ok) {
            execRes = buildTier3Notice({ telemetry, capsule, reason: execRes.error || 'handoff_ls_unavailable' });
            if (execRes.inlineMarkdown) {
              queueArtifactInlineNotice(artifactDir, cid, execRes.inlineMarkdown);
            }
          } else {
            state.lastHandoffAtMs = Date.now();
            state.lastHandoffTo = execRes.newConversationId;
            saveState();
          }

          return { ok: true, result: execRes, capsule, telemetry };
        });
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'not_found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || 'internal_error' });
    }
  });

  return { server, dataDir, startedAtMs };
}

export async function startDaemon({
  port,
  homeDir = homedir(),
  pluginDataDir,
  env = process.env,
} = {}) {
  const resolvedPort =
    port !== undefined && port !== null
      ? Number(port) || 0
      : Number(env?.ANTIGRAVITY_SIDECAR_WEB_PORT || env?.SIDECAR_PORT || env?.PORT || 0) || 0;
  const { server, dataDir, startedAtMs } = createDaemonServer({ homeDir, pluginDataDir, env });
  const runtimeFile = join(dataDir, 'daemon-runtime.json');

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(resolvedPort, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : resolvedPort;
  const runtime = {
    pid: process.pid,
    port: actualPort,
    baseUrl: `http://127.0.0.1:${actualPort}`,
    startedAtMs,
  };
  writeJsonAtomic(runtimeFile, runtime);
  if (env?.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    console.log(`[sidecar] listening on 127.0.0.1:${actualPort}`);
  }

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      const current = readJsonSafe(runtimeFile, null);
      if (current && current.pid === process.pid) unlinkSync(runtimeFile);
    } catch {
      // Ignore cleanup errors
    }
    try {
      server.close();
    } catch {
      // Ignore close errors
    }
  };

  const onSignal = () => {
    cleanup();
    process.exit(0);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  return { server, runtime, runtimeFile, cleanup };
}

const isEntrypoint = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  await startDaemon();
}
