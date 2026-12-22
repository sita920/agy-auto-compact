import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = {
  name: 'agy-auto-compact_capsule',
  version: '1.0.0',
};

const MAX_PINNED_FACTS = 10;
const MAX_CAPSULE_TOKENS = 1200;
const DEFAULT_DAEMON_TIMEOUT_MS = 2500;

export const TOOLS = [
  {
    name: 'compact_pin_fact',
    description:
      'Pin a critical fact or decision (deduplicated, max 10 items) into .auto_compact_state.json and update compact_capsule.json if present.',
    inputSchema: {
      type: 'object',
      properties: {
        fact: {
          type: 'string',
          description: 'Fact, constraint, or decision to preserve across compaction.',
        },
        category: {
          type: 'string',
          description: 'Optional category label (e.g., decision, constraint, architecture, todo).',
        },
        conversationId: {
          type: 'string',
          description: 'Conversation ID (defaults to ANTIGRAVITY_CONVERSATION_ID).',
        },
        artifactDir: {
          type: 'string',
          description: 'Explicit artifact directory override.',
        },
      },
      required: ['fact'],
    },
  },
  {
    name: 'compact_status',
    description:
      'Return live watermark, 10-channel telemetry breakdown, compressibleRatio, hysteresis band, cooldown status, pinned facts count, and daemon status.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: 'Conversation ID (defaults to ANTIGRAVITY_CONVERSATION_ID).',
        },
        artifactDir: {
          type: 'string',
          description: 'Explicit artifact directory override.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory for workspace-scoped telemetry.',
        },
      },
    },
  },
  {
    name: 'compact_now',
    description:
      'Build a fresh compact_capsule.json (<= 1200 tokens) and trigger compaction via executeCompaction or the local daemon.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: 'Conversation ID (defaults to ANTIGRAVITY_CONVERSATION_ID).',
        },
        artifactDir: {
          type: 'string',
          description: 'Explicit artifact directory override.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory context.',
        },
        force: {
          type: 'boolean',
          description: 'Bypass hysteresis/cooldown checks when triggering compaction.',
        },
      },
    },
  },
  {
    name: 'compact_handoff',
    description:
      'Build a fresh compact_capsule.json and trigger Tier 2 official CreateConversation + UpdateConversation handoff via executeTier2Handoff.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: 'Conversation ID (defaults to ANTIGRAVITY_CONVERSATION_ID).',
        },
        artifactDir: {
          type: 'string',
          description: 'Explicit artifact directory override.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory context.',
        },
        title: {
          type: 'string',
          description: 'Title for the newly created handoff conversation.',
        },
        model: {
          type: 'string',
          description: 'Optional target model identifier for the new conversation.',
        },
        projectId: {
          type: 'string',
          description: 'Optional project identifier.',
        },
        environmentId: {
          type: 'string',
          description: 'Optional environment identifier.',
        },
      },
    },
  },
];

class UnknownToolError extends Error {
  constructor(toolName) {
    super(`Unknown tool: ${toolName}`);
    this.name = 'UnknownToolError';
  }
}

function getEnv(deps) {
  return deps?.env || process.env;
}

function getHomedir(deps) {
  return typeof deps?.homedir === 'function' ? deps.homedir() : os.homedir();
}

function getNow(deps) {
  return typeof deps?.now === 'function' ? deps.now() : Date.now();
}

async function readJsonSafe(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function writeJsonAtomic(filePath, data) {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tmpPath, serialized, 'utf8');
    await rename(tmpPath, filePath);
  } catch (err) {
    try {
      await rm(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failure
    }
    if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EXDEV')) {
      await writeFile(filePath, serialized, 'utf8');
      return;
    }
    throw err;
  }
}

async function safeImport(relativePath, override) {
  if (override !== undefined) return override;
  try {
    const targetUrl = new URL(relativePath, import.meta.url).href;
    return await import(targetUrl);
  } catch {
    return null;
  }
}

async function loadPluginModules(deps = {}) {
  const [telemetry, policyEngine, common, capsuleBuilder, executor, compactor, handoff] = await Promise.all([
    safeImport('../sidecars/daemon/telemetry.mjs', deps.telemetry),
    safeImport('../sidecars/daemon/policy-engine.mjs', deps.policyEngine),
    safeImport('../hooks/common.mjs', deps.common),
    safeImport('../sidecars/daemon/capsule-builder.mjs', deps.capsuleBuilder),
    safeImport('../sidecars/daemon/executor.mjs', deps.executor),
    safeImport('../sidecars/daemon/compactor.mjs', deps.compactor),
    safeImport('../sidecars/daemon/handoff.mjs', deps.handoff),
  ]);
  return { telemetry, policyEngine, common, capsuleBuilder, executor, compactor, handoff };
}

function resolvePaths(args = {}, deps = {}, modules = {}) {
  const env = getEnv(deps);
  const home = getHomedir(deps);
  const common = modules.common;

  const conversationId =
    (typeof args.conversationId === 'string' && args.conversationId.trim()) ||
    (typeof env.ANTIGRAVITY_CONVERSATION_ID === 'string' && env.ANTIGRAVITY_CONVERSATION_ID.trim()) ||
    (typeof common?.getConversationId === 'function' ? common.getConversationId() : '') ||
    '';

  let artifactDir = '';
  if (typeof args.artifactDir === 'string' && args.artifactDir.trim()) {
    artifactDir = resolve(args.artifactDir.trim());
  } else if (conversationId) {
    artifactDir =
      typeof common?.getArtifactDir === 'function'
        ? common.getArtifactDir(conversationId)
        : join(home, '.gemini', 'antigravity', 'brain', conversationId);
  }

  const scratchDir = artifactDir ? join(artifactDir, 'scratch') : '';
  const statePath = scratchDir ? join(scratchDir, '.auto_compact_state.json') : '';
  const capsulePath = scratchDir ? join(scratchDir, 'compact_capsule.json') : '';
  const rootCapsulePath = artifactDir ? join(artifactDir, 'compact_capsule.json') : '';

  return {
    conversationId,
    artifactDir,
    scratchDir,
    statePath,
    capsulePath,
    rootCapsulePath,
    cwd: typeof args.cwd === 'string' && args.cwd.trim() ? resolve(args.cwd.trim()) : process.cwd(),
  };
}

function normalizePinnedFactEntry(item, fallbackTimeIso) {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    return trimmed ? { fact: trimmed, category: 'general', pinnedAt: fallbackTimeIso } : null;
  }
  if (item && typeof item === 'object') {
    const factText = typeof item.fact === 'string' ? item.fact.trim() : '';
    if (!factText) return null;
    const category =
      typeof item.category === 'string' && item.category.trim() ? item.category.trim() : 'general';
    const pinnedAt =
      typeof item.pinnedAt === 'string' && item.pinnedAt.trim() ? item.pinnedAt.trim() : fallbackTimeIso;
    return { fact: factText, category, pinnedAt };
  }
  return null;
}

function estimateTokens(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3.2);
}

function fitCapsuleWithinBudget(capsule, maxTokens = MAX_CAPSULE_TOKENS) {
  const clone = structuredClone(capsule);
  let serialized = JSON.stringify(clone, null, 2);
  if (estimateTokens(serialized) <= maxTokens) {
    return { capsule: clone, tokenEstimate: estimateTokens(serialized) };
  }

  if (typeof clone.summary === 'string' && clone.summary.length > 400) {
    clone.summary = `${clone.summary.slice(0, 400)}...`;
  }
  if (Array.isArray(clone.activeFiles) && clone.activeFiles.length > 10) {
    clone.activeFiles = clone.activeFiles.slice(0, 10);
  }
  if (Array.isArray(clone.recentDecisions) && clone.recentDecisions.length > 8) {
    clone.recentDecisions = clone.recentDecisions.slice(-8);
  }

  while (estimateTokens(serialized) > maxTokens && Array.isArray(clone.recentErrorsAndConstraints) && clone.recentErrorsAndConstraints.length > 0) {
    clone.recentErrorsAndConstraints.shift();
    serialized = JSON.stringify(clone);
  }
  while (estimateTokens(serialized) > maxTokens && Array.isArray(clone.workspaceTruth?.diffStat) && clone.workspaceTruth.diffStat.length > 0) {
    clone.workspaceTruth.diffStat.pop();
    serialized = JSON.stringify(clone);
  }
  while (estimateTokens(serialized) > maxTokens && Array.isArray(clone.workspaceTruth?.statusShort) && clone.workspaceTruth.statusShort.length > 0) {
    clone.workspaceTruth.statusShort.pop();
    serialized = JSON.stringify(clone);
  }
  while (estimateTokens(serialized) > maxTokens && Array.isArray(clone.recentUserIntents) && clone.recentUserIntents.length > 0) {
    clone.recentUserIntents.shift();
    serialized = JSON.stringify(clone);
  }

  serialized = JSON.stringify(clone);
  while (estimateTokens(serialized) > maxTokens && Array.isArray(clone.pinnedFacts) && clone.pinnedFacts.length > 1) {
    clone.pinnedFacts.shift();
    serialized = JSON.stringify(clone);
  }

  if (estimateTokens(serialized) > maxTokens && typeof clone.summary === 'string') {
    const excessChars = Math.max(0, clone.summary.length - 120);
    clone.summary = excessChars > 0 ? clone.summary.slice(0, 120) : '';
    serialized = JSON.stringify(clone);
  }

  while (estimateTokens(serialized) > maxTokens && Array.isArray(clone.activeFiles) && clone.activeFiles.length > 0) {
    clone.activeFiles.pop();
    serialized = JSON.stringify(clone);
  }

  return { capsule: clone, tokenEstimate: estimateTokens(serialized) };
}

async function discoverDaemonUrl(paths, deps, modules) {
  if (typeof deps?.daemonUrl === 'string' && deps.daemonUrl.trim()) {
    return deps.daemonUrl.trim().replace(/\/+$/, '');
  }
  const env = getEnv(deps);
  if (typeof env.AGY_AUTO_COMPACT_DAEMON_URL === 'string' && env.AGY_AUTO_COMPACT_DAEMON_URL.trim()) {
    return env.AGY_AUTO_COMPACT_DAEMON_URL.trim().replace(/\/+$/, '');
  }
  if (typeof modules.common?.getDaemonUrl === 'function') {
    const url = await modules.common.getDaemonUrl(paths);
    if (typeof url === 'string' && url.trim()) return url.trim().replace(/\/+$/, '');
  }

  const home = getHomedir(deps);
  const envDirs = [env.AUTO_COMPACT_PLUGIN_DATA, env.AGY_AUTO_COMPACT_DATA_DIR, env.PLUGIN_DATA]
    .filter((v) => typeof v === 'string' && v.trim() && !v.includes('${'))
    .map((v) => v.trim());

  const candidates = [
    ...envDirs.map((d) => join(d, 'daemon-runtime.json')),
    join(home, '.gemini', 'antigravity', 'sidecar_data', 'agy-auto-compact', 'daemon', 'data', 'daemon-runtime.json'),
    join(home, '.gemini', 'antigravity', 'sidecar_data', 'agy-auto-compact', 'daemon-runtime.json'),
    paths.scratchDir ? join(paths.scratchDir, '.auto_compact_daemon.json') : '',
    join(home, '.gemini', 'antigravity', 'auto-compact', 'daemon.json'),
    join(home, '.gemini', 'antigravity', 'auto-compact-daemon.json'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    const info = await readJsonSafe(candidate);
    if (info) {
      if (typeof info.baseUrl === 'string' && info.baseUrl.trim()) {
        return info.baseUrl.trim().replace(/\/+$/, '');
      }
      if (typeof info.url === 'string' && info.url.trim()) {
        return info.url.trim().replace(/\/+$/, '');
      }
      if (Number.isInteger(info.port) && info.port > 0) {
        const host = typeof info.host === 'string' && info.host.trim() ? info.host.trim() : '127.0.0.1';
        return `http://${host}:${info.port}`;
      }
    }
  }
  return null;
}

async function fetchJson(url, options = {}, deps = {}) {
  const fetchFn = deps?.fetch || globalThis.fetch;
  if (typeof fetchFn !== 'function') return null;

  const controller = new AbortController();
  const timeoutMs = deps?.daemonTimeoutMs ?? DEFAULT_DAEMON_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchFn(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        ...(options.headers || {}),
      },
    });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { raw: text };
    }
    return { ok: res.ok, status: res.status, body };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function queryDaemonStatus(daemonUrl, paths, deps) {
  if (!daemonUrl) return null;
  const qs = new URLSearchParams();
  if (paths.conversationId) qs.set('conversationId', paths.conversationId);
  if (paths.artifactDir) qs.set('artifactDir', paths.artifactDir);
  if (paths.cwd) qs.set('cwd', paths.cwd);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';

  for (const endpoint of ['/api/status', '/status', '/health']) {
    const resp = await fetchJson(`${daemonUrl}${endpoint}${suffix}`, { method: 'GET' }, deps);
    if (resp?.ok && resp.body && typeof resp.body === 'object') {
      return { endpoint, data: resp.body };
    }
  }
  return null;
}

async function invokeFirstFunction(candidates, arg) {
  for (const [obj, fnName] of candidates) {
    if (obj && typeof obj[fnName] === 'function') {
      return await obj[fnName](arg);
    }
  }
  return null;
}

async function collectTelemetrySnapshot(paths, state, modules, deps = {}) {
  const env = getEnv(deps);
  const home = getHomedir(deps);
  const agyDir = env.AGY_DIR || join(home, '.gemini', 'antigravity');
  const ctx = {
    conversationId: paths.conversationId,
    artifactDir: paths.artifactDir,
    cwd: paths.cwd,
    state,
    agyDir,
    snapshotPath: deps.snapshotPath,
    dbPath: deps.dbPath,
  };
  const telemetry = modules.telemetry;
  if (!telemetry) return null;
  return await invokeFirstFunction(
    [
      [telemetry, 'collectTelemetry'],
      [telemetry, 'getTelemetry'],
      [telemetry, 'computeTelemetry'],
      [telemetry, 'sampleTelemetry'],
      [telemetry, 'readTelemetry'],
      [telemetry, 'default'],
    ],
    ctx,
  );
}

function resolveEffectivePolicyConfig(deps, modules) {
  if (deps?.policy && typeof deps.policy === 'object') {
    return deps.policy;
  }
  const env = getEnv(deps);
  const pluginDataDir =
    deps?.pluginDataDir ||
    modules.executor?.resolvePluginDataDir?.({ homeDir: getHomedir(deps), env }) ||
    undefined;
  if (typeof modules.common?.loadPolicy === 'function') {
    return modules.common.loadPolicy(pluginDataDir);
  }
  return modules.policyEngine?.DEFAULT_POLICY || undefined;
}

async function evaluatePolicySnapshot(paths, state, telemetryData, modules, policyConfig) {
  const ctx = {
    conversationId: paths.conversationId,
    artifactDir: paths.artifactDir,
    cwd: paths.cwd,
    state,
    telemetry: telemetryData,
    policy: policyConfig,
  };
  const policy = modules.policyEngine;
  if (!policy) return null;
  return await invokeFirstFunction(
    [
      [policy, 'evaluatePolicy'],
      [policy, 'getPolicyStatus'],
      [policy, 'getStatus'],
      [policy, 'assessPolicy'],
      [policy, 'computePolicy'],
      [policy, 'default'],
    ],
    ctx,
  );
}

async function buildAndSaveCapsule(paths, state, telemetryData, policyData, deps, modules) {
  const nowIso = new Date(getNow(deps)).toISOString();
  const pinnedFacts = Array.isArray(state?.pinnedFacts)
    ? state.pinnedFacts.map((item) => normalizePinnedFactEntry(item, nowIso)).filter(Boolean).slice(-MAX_PINNED_FACTS)
    : [];

  let candidateCapsule = null;
  const builderCtx = {
    conversationId: paths.conversationId,
    artifactDir: paths.artifactDir,
    cwd: paths.cwd,
    state,
    pinnedFacts,
    telemetry: telemetryData,
    policy: policyData,
    maxTokens: MAX_CAPSULE_TOKENS,
  };

  if (typeof deps?.buildCapsule === 'function') {
    candidateCapsule = await deps.buildCapsule(builderCtx);
  } else {
    candidateCapsule = await invokeFirstFunction(
      [
        [modules.capsuleBuilder, 'buildCapsule'],
        [modules.common, 'buildCompactCapsule'],
        [modules.common, 'buildCapsule'],
        [modules.policyEngine, 'buildCompactCapsule'],
        [modules.policyEngine, 'buildCapsule'],
        [modules.telemetry, 'buildCompactCapsule'],
        [modules.telemetry, 'buildCapsule'],
      ],
      builderCtx,
    );
  }

  if (!candidateCapsule || typeof candidateCapsule !== 'object') {
    candidateCapsule = {
      schemaVersion: 1,
      conversationId: paths.conversationId || null,
      cwd: paths.cwd,
      generatedAt: nowIso,
      watermark: policyData?.watermark ?? telemetryData?.watermark ?? state?.watermark ?? null,
      compressibleRatio:
        policyData?.compressibleRatio ?? telemetryData?.compressibleRatio ?? state?.compressibleRatio ?? null,
      hysteresisBand:
        policyData?.hysteresisBand ?? policyData?.band ?? telemetryData?.hysteresisBand ?? state?.hysteresisBand ?? null,
      pinnedFacts,
      summary: typeof state?.summary === 'string' ? state.summary : '',
      activeFiles: Array.isArray(state?.activeFiles) ? state.activeFiles.slice(0, 15) : [],
      recentDecisions: Array.isArray(state?.recentDecisions) ? state.recentDecisions.slice(-10) : [],
    };
  } else if (!Array.isArray(candidateCapsule.pinnedFacts)) {
    candidateCapsule = { ...candidateCapsule, pinnedFacts };
  }

  const { capsule, tokenEstimate } = fitCapsuleWithinBudget(candidateCapsule, MAX_CAPSULE_TOKENS);

  if (paths.capsulePath) {
    await writeJsonAtomic(paths.capsulePath, capsule);
  }
  if (paths.rootCapsulePath && existsSync(paths.rootCapsulePath)) {
    await writeJsonAtomic(paths.rootCapsulePath, capsule);
  }

  return { capsule, tokenEstimate, capsulePath: paths.capsulePath || null };
}

async function handlePinFact(args, deps, modules) {
  const factRaw = typeof args?.fact === 'string' ? args.fact.trim() : '';
  if (!factRaw) {
    throw new Error('compact_pin_fact requires a non-empty string "fact".');
  }

  const paths = resolvePaths(args, deps, modules);
  if (!paths.artifactDir) {
    throw new Error('compact_pin_fact requires "conversationId" or "artifactDir" (or ANTIGRAVITY_CONVERSATION_ID).');
  }

  const nowIso = new Date(getNow(deps)).toISOString();
  const category =
    typeof args?.category === 'string' && args.category.trim() ? args.category.trim() : 'general';

  const existingState = (await readJsonSafe(paths.statePath)) || {};
  const existingFacts = Array.isArray(existingState.pinnedFacts)
    ? existingState.pinnedFacts.map((item) => normalizePinnedFactEntry(item, nowIso)).filter(Boolean)
    : [];

  const deduped = existingFacts.filter((item) => item.fact !== factRaw);
  const newEntry = { fact: factRaw, category, pinnedAt: nowIso };
  deduped.push(newEntry);

  const bounded = deduped.slice(-MAX_PINNED_FACTS);
  const nextState = {
    ...existingState,
    conversationId: paths.conversationId || existingState.conversationId || null,
    pinnedFacts: bounded,
    updatedAt: nowIso,
  };

  await writeJsonAtomic(paths.statePath, nextState);

  const capsuleTargets = [paths.capsulePath, paths.rootCapsulePath].filter(
    (p, idx, arr) => p && arr.indexOf(p) === idx && existsSync(p),
  );
  let capsuleUpdated = false;
  for (const target of capsuleTargets) {
    const capsule = await readJsonSafe(target);
    if (capsule) {
      const updated = { ...capsule, pinnedFacts: bounded, updatedAt: nowIso };
      const { capsule: fitted } = fitCapsuleWithinBudget(updated, MAX_CAPSULE_TOKENS);
      await writeJsonAtomic(target, fitted);
      capsuleUpdated = true;
    }
  }

  return {
    ok: true,
    conversationId: paths.conversationId || null,
    artifactDir: paths.artifactDir,
    statePath: paths.statePath,
    pinnedFact: newEntry,
    pinnedFactsCount: bounded.length,
    pinnedFacts: bounded,
    capsuleUpdated,
  };
}

async function handleStatus(args, deps, modules) {
  const paths = resolvePaths(args, deps, modules);
  const state = paths.statePath ? (await readJsonSafe(paths.statePath)) || {} : {};
  const daemonUrl = await discoverDaemonUrl(paths, deps, modules);
  const daemonResp = await queryDaemonStatus(daemonUrl, paths, deps);
  const daemonBody = daemonResp?.data || null;
  const policyConfig = daemonBody?.policy || resolveEffectivePolicyConfig(deps, modules);

  const telemetryData =
    daemonBody?.telemetry || (await collectTelemetrySnapshot(paths, state, modules, deps));
  const decisionData =
    daemonBody?.decision ||
    (await evaluatePolicySnapshot(paths, state, telemetryData, modules, policyConfig));
  const daemonState = daemonBody?.state || {};

  const pinnedFacts = Array.isArray(state.pinnedFacts) ? state.pinnedFacts : [];
  const nowMs = getNow(deps);

  const watermark =
    daemonBody?.watermark ??
    telemetryData?.usedPct ??
    telemetryData?.watermark ??
    decisionData?.usedPct ??
    state.watermark ??
    null;
  const channels =
    daemonBody?.channels ??
    daemonBody?.channelBreakdown ??
    telemetryData?.channels ??
    telemetryData?.channelBreakdown ??
    decisionData?.channels ??
    null;
  const compressibleRatio =
    daemonBody?.compressibleRatio ??
    telemetryData?.compressibleRatio ??
    decisionData?.compressibleRatio ??
    state.compressibleRatio ??
    null;
  const hysteresisBand =
    daemonBody?.hysteresisBand ??
    daemonBody?.band ??
    decisionData?.band ??
    decisionData?.hysteresisBand ??
    telemetryData?.hysteresisBand ??
    state.hysteresisBand ??
    state.lastBand ??
    null;

  const rawCooldown =
    daemonBody?.cooldown ??
    decisionData?.cooldown ??
    (decisionData?.band === 'COOLDOWN'
      ? {
          active: true,
          remainingMs: decisionData.cooldownRemainingMs ?? 0,
          reason: decisionData.reason,
          untilMs: daemonState.cooldownUntilMs ?? state.cooldownUntilMs ?? null,
        }
      : null) ??
    state.cooldown ??
    null;
  const cooldownUntilMs =
    typeof rawCooldown?.untilMs === 'number'
      ? rawCooldown.untilMs
      : typeof rawCooldown?.until === 'string'
        ? Date.parse(rawCooldown.until)
        : typeof daemonState.cooldownUntilMs === 'number'
          ? daemonState.cooldownUntilMs
          : typeof state.cooldownUntilMs === 'number'
            ? state.cooldownUntilMs
            : null;
  const remainingMs =
    typeof rawCooldown?.remainingMs === 'number'
      ? rawCooldown.remainingMs
      : Number.isFinite(cooldownUntilMs)
        ? Math.max(0, cooldownUntilMs - nowMs)
        : 0;
  const cooldown =
    rawCooldown && typeof rawCooldown === 'object'
      ? {
          active: typeof rawCooldown.active === 'boolean' ? rawCooldown.active : remainingMs > 0,
          remainingMs,
          ...rawCooldown,
        }
      : {
          active: remainingMs > 0,
          remainingMs,
          lastCompactAt: daemonState.lastCompactionAtMs || state.lastCompactAt || null,
        };

  return {
    ok: true,
    conversationId: paths.conversationId || null,
    artifactDir: paths.artifactDir || null,
    watermark,
    channels,
    compressibleRatio,
    hysteresisBand,
    cooldown,
    pinnedFactsCount: daemonBody?.pinnedFactsCount ?? pinnedFacts.length,
    daemon: {
      running: Boolean(daemonResp),
      url: daemonUrl,
      endpoint: daemonResp?.endpoint || null,
    },
    modulesLoaded: {
      telemetry: Boolean(modules.telemetry),
      policyEngine: Boolean(modules.policyEngine),
      common: Boolean(modules.common),
      capsuleBuilder: Boolean(modules.capsuleBuilder),
      executor: Boolean(modules.executor),
    },
  };
}

async function handleCompactNow(args, deps, modules) {
  const paths = resolvePaths(args, deps, modules);
  const state = paths.statePath ? (await readJsonSafe(paths.statePath)) || {} : {};
  const policyConfig = resolveEffectivePolicyConfig(deps, modules);
  const telemetryData = await collectTelemetrySnapshot(paths, state, modules, deps);
  const decisionData = await evaluatePolicySnapshot(paths, state, telemetryData, modules, policyConfig);
  const { capsule, tokenEstimate, capsulePath } = await buildAndSaveCapsule(
    paths,
    state,
    telemetryData,
    decisionData,
    deps,
    modules,
  );

  const env = getEnv(deps);
  const homeDir = getHomedir(deps);
  const execCtx = {
    conversationId: paths.conversationId,
    artifactDir: paths.artifactDir,
    cwd: paths.cwd,
    force: Boolean(args?.force),
    capsule,
    capsulePath,
    state,
    telemetry: telemetryData,
    policy: policyConfig,
    decision: decisionData,
    env,
    homeDir,
    pluginDataDir: deps?.pluginDataDir,
    fetchImpl: deps?.fetch,
    cdpImpl: deps?.cdpImpl,
    getRunState: deps?.getRunState,
    pollCheckpoint: deps?.pollCheckpoint,
    lockPath: deps?.lockPath,
  };

  const executeFn =
    deps?.executeCompaction ||
    modules.executor?.executeCompaction ||
    modules.policyEngine?.executeCompaction ||
    modules.common?.executeCompaction ||
    modules.compactor?.executeCompaction ||
    null;

  if (typeof executeFn === 'function') {
    const result = await executeFn(execCtx);
    return {
      ok: result?.ok ?? true,
      tier: result?.tier ?? result?.tierUsed ?? 1,
      outcome: result?.outcome ?? result?.status ?? result?.reason ?? 'compacted',
      capsulePath,
      tokenEstimate,
      details: result ?? null,
    };
  }

  const daemonUrl = await discoverDaemonUrl(paths, deps, modules);
  if (daemonUrl) {
    const resp = await fetchJson(
      `${daemonUrl}/api/notify/compact`,
      {
        method: 'POST',
        body: JSON.stringify({
          conversationId: paths.conversationId,
          artifactDir: paths.artifactDir,
          cwd: paths.cwd,
          force: Boolean(args?.force),
          capsulePath,
          capsule,
        }),
      },
      deps,
    );
    if (resp?.ok) {
      return {
        ok: resp.body?.ok ?? true,
        tier: resp.body?.tier ?? resp.body?.tierUsed ?? resp.body?.result?.tier ?? 'daemon',
        outcome: resp.body?.outcome ?? resp.body?.status ?? 'notified_daemon',
        capsulePath,
        tokenEstimate,
        details: resp.body,
      };
    }
    return {
      ok: false,
      tier: null,
      outcome: 'daemon_request_failed',
      capsulePath,
      tokenEstimate,
      error: `Daemon /api/notify/compact returned status ${resp?.status ?? 'unreachable'}`,
    };
  }

  return {
    ok: false,
    tier: null,
    outcome: 'unavailable',
    capsulePath,
    tokenEstimate,
    error: 'executeCompaction is not available and local daemon is not running.',
  };
}

async function handleCompactHandoff(args, deps, modules) {
  const paths = resolvePaths(args, deps, modules);
  const state = paths.statePath ? (await readJsonSafe(paths.statePath)) || {} : {};
  const policyConfig = resolveEffectivePolicyConfig(deps, modules);
  const telemetryData = await collectTelemetrySnapshot(paths, state, modules, deps);
  const decisionData = await evaluatePolicySnapshot(paths, state, telemetryData, modules, policyConfig);
  const { capsule, tokenEstimate, capsulePath } = await buildAndSaveCapsule(
    paths,
    state,
    telemetryData,
    decisionData,
    deps,
    modules,
  );

  const env = getEnv(deps);
  const homeDir = getHomedir(deps);
  const handoffCtx = {
    conversationId: paths.conversationId,
    artifactDir: paths.artifactDir,
    cwd: paths.cwd,
    title: typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : undefined,
    model: typeof args?.model === 'string' && args.model.trim() ? args.model.trim() : undefined,
    projectId: typeof args?.projectId === 'string' && args.projectId.trim() ? args.projectId.trim() : undefined,
    environmentId:
      typeof args?.environmentId === 'string' && args.environmentId.trim()
        ? args.environmentId.trim()
        : undefined,
    capsule,
    capsulePath,
    state,
    telemetry: telemetryData,
    policy: policyConfig,
    decision: decisionData,
    env,
    homeDir,
    pluginDataDir: deps?.pluginDataDir,
    fetchImpl: deps?.fetch,
  };

  const handoffFn =
    deps?.executeTier2Handoff ||
    modules.executor?.executeTier2Handoff ||
    modules.policyEngine?.executeTier2Handoff ||
    modules.common?.executeTier2Handoff ||
    modules.handoff?.executeTier2Handoff ||
    null;

  if (typeof handoffFn === 'function') {
    const result = await handoffFn(handoffCtx);
    return {
      ok: result?.ok ?? true,
      tier: result?.tier ?? 2,
      newConversationId: result?.newConversationId ?? result?.conversationId ?? result?.id ?? null,
      handoffSummary: result?.handoffSummary ?? result?.summary ?? capsule.summary ?? null,
      capsulePath,
      tokenEstimate,
      details: result ?? null,
    };
  }

  const daemonUrl = await discoverDaemonUrl(paths, deps, modules);
  if (daemonUrl) {
    const resp = await fetchJson(
      `${daemonUrl}/api/notify/handoff`,
      {
        method: 'POST',
        body: JSON.stringify(handoffCtx),
      },
      deps,
    );
    if (resp?.ok) {
      return {
        ok: resp.body?.ok ?? true,
        tier: resp.body?.tier ?? resp.body?.result?.tier ?? 2,
        newConversationId:
          resp.body?.newConversationId ?? resp.body?.result?.newConversationId ?? resp.body?.conversationId ?? null,
        handoffSummary: resp.body?.handoffSummary ?? resp.body?.summary ?? capsule.summary ?? null,
        capsulePath,
        tokenEstimate,
        details: resp.body,
      };
    }
  }

  return {
    ok: false,
    tier: 2,
    newConversationId: null,
    handoffSummary: null,
    capsulePath,
    tokenEstimate,
    error: 'executeTier2Handoff is not available and local daemon is not running.',
  };
}

export async function handleToolCall(name, args = {}, deps = {}) {
  const modules = await loadPluginModules(deps);
  switch (name) {
    case 'compact_pin_fact':
      return await handlePinFact(args, deps, modules);
    case 'compact_status':
      return await handleStatus(args, deps, modules);
    case 'compact_now':
      return await handleCompactNow(args, deps, modules);
    case 'compact_handoff':
      return await handleCompactHandoff(args, deps, modules);
    default:
      throw new UnknownToolError(String(name || ''));
  }
}

export async function handleJsonRpcMessage(msg, deps = {}) {
  if (!msg || typeof msg !== 'object') return null;

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const method = typeof msg.method === 'string' ? msg.method : '';

  if (method === 'notifications/initialized' || !hasId) {
    return null;
  }

  const id = msg.id;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          tools: {},
        },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === 'ping') {
    return {
      jsonrpc: '2.0',
      id,
      result: {},
    };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: TOOLS,
      },
    };
  }

  if (method === 'tools/call') {
    const toolName = msg.params?.name;
    const toolArgs = msg.params?.arguments ?? {};
    if (typeof toolName !== 'string' || !toolName) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32602,
          message: 'Invalid params: "name" must be a non-empty string.',
        },
      };
    }

    try {
      const output = await handleToolCall(toolName, toolArgs, deps);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify(output, null, 2),
            },
          ],
          isError: output?.ok === false,
        },
      };
    } catch (err) {
      if (err instanceof UnknownToolError) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: err.message,
          },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2),
            },
          ],
          isError: true,
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32601,
      message: `Method not found: ${method}`,
    },
  };
}

function startStdioServer() {
  let rawBuffer = Buffer.alloc(0);
  let lastFramingMode = 'line';
  let writeChain = Promise.resolve();
  let closing = false;

  function writeMessage(payload, mode) {
    const serialized = JSON.stringify(payload);
    try {
      if (mode === 'lsp') {
        const byteLen = Buffer.byteLength(serialized, 'utf8');
        process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${serialized}`);
      } else {
        process.stdout.write(`${serialized}\n`);
      }
    } catch {
      // Ignore broken pipe on shutdown
    }
  }

  function enqueueDispatch(parsed, mode) {
    writeChain = writeChain
      .then(async () => {
        if (Array.isArray(parsed)) {
          const responses = [];
          for (const item of parsed) {
            const resp = await handleJsonRpcMessage(item);
            if (resp) responses.push(resp);
          }
          if (responses.length > 0) {
            writeMessage(responses, mode);
          }
          return;
        }
        const resp = await handleJsonRpcMessage(parsed);
        if (resp) {
          writeMessage(resp, mode);
        }
      })
      .catch(() => {
        // Keep stdio loop alive across unexpected dispatch errors
      });
  }

  function trimLeadingWhitespace(buf) {
    let idx = 0;
    while (idx < buf.length) {
      const b = buf[idx];
      if (b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a) {
        idx += 1;
      } else {
        break;
      }
    }
    return idx === 0 ? buf : buf.subarray(idx);
  }

  function drainBuffer(flushFinal = false) {
    while (rawBuffer.length > 0) {
      const preview = rawBuffer.subarray(0, Math.min(rawBuffer.length, 64)).toString('utf8');
      const trimmedPreview = preview.trimStart();

      if (/^(Content-Length|Content-Type):/i.test(trimmedPreview)) {
        rawBuffer = trimLeadingWhitespace(rawBuffer);
        lastFramingMode = 'lsp';
        const crlfIdx = rawBuffer.indexOf('\r\n\r\n');
        const lfIdx = crlfIdx < 0 ? rawBuffer.indexOf('\n\n') : -1;
        const headerEnd = crlfIdx >= 0 ? crlfIdx : lfIdx;
        const sepLen = crlfIdx >= 0 ? 4 : 2;
        if (headerEnd < 0) return;

        const headerStr = rawBuffer.subarray(0, headerEnd).toString('utf8');
        const lenMatch = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!lenMatch) {
          rawBuffer = rawBuffer.subarray(headerEnd + sepLen);
          continue;
        }
        const contentLen = Number(lenMatch[1]);
        const totalLen = headerEnd + sepLen + contentLen;
        if (rawBuffer.length < totalLen) return;

        const bodyStr = rawBuffer.subarray(headerEnd + sepLen, totalLen).toString('utf8');
        rawBuffer = rawBuffer.subarray(totalLen);
        try {
          enqueueDispatch(JSON.parse(bodyStr), 'lsp');
        } catch {
          writeMessage(
            { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
            'lsp',
          );
        }
        continue;
      }

      const nlIdx = rawBuffer.indexOf(0x0a);
      if (nlIdx < 0) {
        if (!flushFinal) return;
        const tailStr = rawBuffer.toString('utf8').trim();
        rawBuffer = Buffer.alloc(0);
        if (!tailStr) return;
        try {
          enqueueDispatch(JSON.parse(tailStr), 'line');
        } catch {
          writeMessage(
            { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
            'line',
          );
        }
        return;
      }

      const lineStr = rawBuffer.subarray(0, nlIdx).toString('utf8').trim();
      rawBuffer = rawBuffer.subarray(nlIdx + 1);
      if (!lineStr) continue;

      lastFramingMode = 'line';
      try {
        enqueueDispatch(JSON.parse(lineStr), 'line');
      } catch {
        writeMessage(
          { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
          lastFramingMode,
        );
      }
    }
  }

  function shutdown() {
    if (closing) return;
    closing = true;
    drainBuffer(true);
    writeChain.finally(() => {
      process.exit(0);
    });
  }

  process.stdin.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    rawBuffer = rawBuffer.length === 0 ? buf : Buffer.concat([rawBuffer, buf]);
    drainBuffer(false);
  });

  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.stdout.on('error', () => {});
  process.stdin.resume();
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startStdioServer();
}
