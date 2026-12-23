import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PLUGIN_ROOT = resolve(__dirname, '..');

const {
  formatHydrateText,
  isSubagentTranscript,
  loadPolicy,
  readConvState,
  savePolicy,
  writeConvStateAtomic,
} = await import(pathToFileURL(join(PLUGIN_ROOT, 'hooks', 'common.mjs')).href);
const { evaluateSessionStart } = await import(
  pathToFileURL(join(PLUGIN_ROOT, 'hooks', 'session-start.mjs')).href
);
const { evaluatePreInvocation } = await import(
  pathToFileURL(join(PLUGIN_ROOT, 'hooks', 'pre-invocation.mjs')).href
);
const { computeChannelMetrics } = await import(
  pathToFileURL(join(PLUGIN_ROOT, 'sidecars', 'daemon', 'telemetry.mjs')).href
);
const { DEFAULT_POLICY } = await import(
  pathToFileURL(join(PLUGIN_ROOT, 'sidecars', 'daemon', 'policy-engine.mjs')).href
);
const { evaluateStop } = await import(
  pathToFileURL(join(PLUGIN_ROOT, 'hooks', 'stop.mjs')).href
);
const { buildCapsule, estimateTokens, extractCleanUserIntent } = await import(
  pathToFileURL(join(PLUGIN_ROOT, 'sidecars', 'daemon', 'capsule-builder.mjs')).href
);
const { evaluatePolicy, recordCompactionOutcome } = await import(
  pathToFileURL(join(PLUGIN_ROOT, 'sidecars', 'daemon', 'policy-engine.mjs')).href
);
const { executeCompaction, executeTier1bCdp, executeTier2Handoff } = await import(
  pathToFileURL(join(PLUGIN_ROOT, 'sidecars', 'daemon', 'executor.mjs')).href
);
const { startDaemon } = await import(
  pathToFileURL(join(PLUGIN_ROOT, 'sidecars', 'daemon', 'main.mjs')).href
);
const { handleJsonRpcMessage, handleToolCall, TOOLS } = await import(
  pathToFileURL(join(PLUGIN_ROOT, 'mcp', 'server.mjs')).href
);

function collectPluginFiles(dir, exts, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectPluginFiles(full, exts, out);
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

function makeTempWorkspace(prefix = 'agy-ac-test-') {
  return mkdtempSync(join(os.tmpdir(), prefix));
}

function writeTranscriptLines(artifactDir, lines) {
  const logsDir = join(artifactDir, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(join(logsDir, 'transcript.jsonl'), `${lines.join('\n')}\n`, 'utf-8');
}

function startJsonServer(handler) {
  return new Promise((resolveServer, rejectServer) => {
    const server = http.createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const rawBody = Buffer.concat(chunks).toString('utf-8');
        let body = {};
        try {
          body = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          body = { raw: rawBody };
        }
        await handler({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body,
          res,
        });
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || String(err) }));
      }
    });
    server.once('error', rejectServer);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectServer);
      const addr = server.address();
      resolveServer({
        server,
        port: addr.port,
        address: `127.0.0.1:${addr.port}`,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function assertPreInvocationContract(out) {
  assert.equal(typeof out, 'object');
  assert.notEqual(out, null);
  const keys = Object.keys(out).sort();
  if (keys.length === 0) return;
  assert.deepEqual(keys, ['injectSteps', 'terminationBehavior']);
  assert.ok(Array.isArray(out.injectSteps) && out.injectSteps.length > 0);
  for (const step of out.injectSteps) {
    assert.deepEqual(Object.keys(step), ['systemMessage']);
    assert.equal(typeof step.systemMessage, 'object');
    assert.equal(typeof step.systemMessage.systemMessage, 'string');
  }
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// 1. plugin.json, hooks.json, mcp_config.json, zero hardcoded usernames, zero external npm imports
test('1. Manifest, hooks.json, mcp_config.json & static hygiene', async () => {
  const pluginJson = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'plugin.json'), 'utf-8'));
  const allowedPluginKeys = new Set([
    'name',
    'displayName',
    'version',
    'description',
    'logo',
    'suggestedPrompts',
  ]);
  for (const k of Object.keys(pluginJson)) {
    assert.ok(allowedPluginKeys.has(k), `Unexpected plugin.json top-level key: ${k}`);
  }
  assert.equal(pluginJson.name, 'agy-auto-compact');
  assert.ok(Array.isArray(pluginJson.suggestedPrompts));
  assert.equal(pluginJson.suggestedPrompts.length, 3);
  assert.ok(existsSync(join(PLUGIN_ROOT, pluginJson.logo)), 'plugin.json logo must exist');

  const hooksJson = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'hooks.json'), 'utf-8'));
  const hookEvents = Object.keys(hooksJson['agy-auto-compact'] || {}).sort();
  assert.deepEqual(hookEvents, ['PreInvocation', 'SessionStart', 'Stop']);
  assert.equal(hooksJson['agy-auto-compact'].PreCompact, undefined);

  const mcpJson = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'mcp_config.json'), 'utf-8'));
  assert.ok(mcpJson.mcpServers?.['agy-auto-compact_capsule']);
  assert.deepEqual(mcpJson.mcpServers['agy-auto-compact_capsule'].args, [
    '${PLUGIN_ROOT}/mcp/server.mjs',
  ]);

  const files = collectPluginFiles(PLUGIN_ROOT, ['.mjs', '.json']);
  const userHome = os.homedir();
  const username = os.userInfo().username;
  const escapedUser = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hardcodedUserRe = new RegExp(
    `(?:C:\\\\\\\\Users\\\\\\\\|C:/Users/|/Users/|/home/)${escapedUser}`,
    'i'
  );
  const staticImportRe = /(?:^|\n)\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;

  for (const f of files) {
    const content = readFileSync(f, 'utf-8');
    assert.ok(
      !hardcodedUserRe.test(content) && !content.includes(userHome),
      `Hardcoded user/homedir path found in ${f}`
    );
    if (f.endsWith('.mjs')) {
      for (const match of content.matchAll(staticImportRe)) {
        const spec = match[1];
        assert.ok(
          spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../'),
          `External or non-relative import "${spec}" in ${f}`
        );
      }
    }
  }
});

// 2. Strict ProtoJSON output contract across SessionStart, PreInvocation, Stop (including CLI stdin/stdout & Tier 3)
test('2. Strict ProtoJSON output contract for SessionStart, PreInvocation, Stop', async () => {
  const tmp = makeTempWorkspace('agy-proto-');
  try {
    const artDir = join(tmp, 'art-proto');
    const dataDir = join(tmp, 'data-proto');
    mkdirSync(join(artDir, 'scratch'), { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const ssOut = evaluateSessionStart(
      { conversationId: 'conv-proto-1', artifactDirectoryPath: artDir },
      { pluginDataDir: dataDir }
    );
    assert.deepEqual(ssOut, {});

    const preIdleOut = await evaluatePreInvocation(
      { conversationId: 'conv-proto-1', artifactDirectoryPath: artDir },
      { pluginDataDir: dataDir, getTelemetry: () => ({ usedPct: 30 }) }
    );
    assertPreInvocationContract(preIdleOut);
    assert.deepEqual(preIdleOut, {});

    // Tier 3 pendingInlineNotice -> systemMessage: "" + metadata.user_markdown
    const state = readConvState(artDir, 'conv-proto-1');
    state.pendingInlineNotice = '> **AGY Auto Compact**: Context at 42%';
    writeConvStateAtomic(artDir, 'conv-proto-1', state);

    const preTier3 = await evaluatePreInvocation(
      { conversationId: 'conv-proto-1', artifactDirectoryPath: artDir },
      { pluginDataDir: dataDir, getTelemetry: () => ({ usedPct: 42 }) }
    );
    assertPreInvocationContract(preTier3);
    assert.equal(preTier3.injectSteps[0].systemMessage.systemMessage, '');
    assert.equal(
      preTier3.injectSteps[0].systemMessage.metadata.user_markdown,
      '> **AGY Auto Compact**: Context at 42%'
    );
    assert.deepEqual(Object.keys(preTier3.injectSteps[0].systemMessage).sort(), [
      'metadata',
      'systemMessage',
    ]);

    const preAfterTier3 = await evaluatePreInvocation(
      { conversationId: 'conv-proto-1', artifactDirectoryPath: artDir },
      { pluginDataDir: dataDir, getTelemetry: () => ({ usedPct: 42 }) }
    );
    assert.deepEqual(preAfterTier3, {});

    const stopOut = await evaluateStop(
      {
        conversationId: 'conv-proto-1',
        artifactDirectoryPath: artDir,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
      },
      { pluginDataDir: dataDir, getTelemetry: () => ({ usedPct: 20, promptTokens: 5000 }) }
    );
    assert.deepEqual(stopOut, {});

    // Spawn CLI subprocesses with stdin JSON to verify real process I/O
    for (const script of ['session-start.mjs', 'pre-invocation.mjs', 'stop.mjs']) {
      const stdout = execFileSync(process.execPath, [join(PLUGIN_ROOT, 'hooks', script)], {
        input: JSON.stringify({ conversationId: 'conv-cli', artifactDirectoryPath: artDir }),
        env: { ...process.env, AUTO_COMPACT_PLUGIN_DATA: dataDir },
        encoding: 'utf-8',
      });
      const parsed = JSON.parse(stdout);
      if (script === 'pre-invocation.mjs') assertPreInvocationContract(parsed);
      else assert.deepEqual(parsed, {});
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// 3. Subagent 8KB header interception across ALL 3 hooks
test('3. Subagent 8KB header interception ([HY-EXECUTOR] and SYSTEM_MESSAGE+SYSTEM+sender=UUID)', async () => {
  const tmp = makeTempWorkspace('agy-subagent-');
  try {
    const dataDir = join(tmp, 'data');
    mkdirSync(dataDir, { recursive: true });

    const cases = [
      {
        name: 'hy-executor',
        header: JSON.stringify({
          type: 'USER_INPUT',
          content: '[HY-EXECUTOR] Run isolated task',
        }),
      },
      {
        name: 'system-uuid',
        header: JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM',
          content: '[Message] timestamp=2026-12-22T00:00:00Z sender=4393d0dc-a5c3-4ee4-b4c0-5a7fa49bac84 content=task',
        }),
      },
    ];

    for (const c of cases) {
      const artDir = join(tmp, `art-${c.name}`);
      writeTranscriptLines(artDir, [c.header]);
      assert.equal(isSubagentTranscript(artDir), true, `${c.name} must be detected as subagent`);

      // Seed HARD_GUARD state & pending notice to ensure interception happens BEFORE any injection
      writeConvStateAtomic(artDir, `cid-${c.name}`, { pendingInlineNotice: 'should-not-fire' });

      const ssOut = evaluateSessionStart(
        { conversationId: `cid-${c.name}`, artifactDirectoryPath: artDir, prompt: 'auto-compacted' },
        { pluginDataDir: dataDir }
      );
      assert.deepEqual(ssOut, {});

      const preOut = await evaluatePreInvocation(
        { conversationId: `cid-${c.name}`, artifactDirectoryPath: artDir },
        { pluginDataDir: dataDir, getTelemetry: () => ({ usedPct: 95 }) }
      );
      assert.deepEqual(preOut, {});

      let notifyCalled = false;
      const stopOut = await evaluateStop(
        {
          conversationId: `cid-${c.name}`,
          artifactDirectoryPath: artDir,
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
        },
        {
          pluginDataDir: dataDir,
          getTelemetry: () => ({ usedPct: 95, promptTokens: 350000 }),
          notifyDaemon: async () => {
            notifyCalled = true;
            return { ok: true };
          },
        }
      );
      assert.deepEqual(stopOut, {});
      assert.equal(notifyCalled, false, `${c.name} subagent must never notify daemon`);
    }

    // Verify marker past 8192 bytes is NOT matched
    const artLate = join(tmp, 'art-late');
    const pad = 'x'.repeat(8300);
    writeTranscriptLines(artLate, [JSON.stringify({ type: 'USER_INPUT', content: `${pad} [HY-EXECUTOR]` })]);
    assert.equal(isSubagentTranscript(artLate), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// 4. Steady-state 0-injection idempotency & HARD_GUARD one-shot + hysteresis reset
test('4. Steady-state 0-injection idempotency & HARD_GUARD hysteresis', async () => {
  const tmp = makeTempWorkspace('agy-hg-');
  try {
    const artDir = join(tmp, 'art');
    const dataDir = join(tmp, 'data');
    mkdirSync(join(artDir, 'scratch'), { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    let pct = 50;
    const deps = { pluginDataDir: dataDir, getTelemetry: () => ({ usedPct: pct }) };
    const input = { conversationId: 'conv-hg', artifactDirectoryPath: artDir };

    // Steady-state NORMAL / PREPARE / COMPACT_DUE (<50%) -> {}
    for (const val of [20, 27, 40, 49.9]) {
      pct = val;
      assert.deepEqual(await evaluatePreInvocation(input, deps), {});
    }

    // First transition >= 50% -> fires ONCE
    pct = 50;
    const first = await evaluatePreInvocation(input, deps);
    assertPreInvocationContract(first);
    assert.ok(first.injectSteps[0].systemMessage.systemMessage.includes('[AUTO-COMPACT HARD_GUARD]'));

    // Subsequent turns >= 50% -> idempotent {}
    pct = 55;
    assert.deepEqual(await evaluatePreInvocation(input, deps), {});
    pct = 68;
    assert.deepEqual(await evaluatePreInvocation(input, deps), {});

    // Drop to 46% (>= 50 - 5 = 45) -> stays inside hysteresis, no reset
    pct = 46;
    assert.deepEqual(await evaluatePreInvocation(input, deps), {});
    pct = 51;
    assert.deepEqual(await evaluatePreInvocation(input, deps), {});

    // Drop below 45% -> resets hardGuardNotified
    pct = 44.9;
    assert.deepEqual(await evaluatePreInvocation(input, deps), {});
    assert.equal(readConvState(artDir, 'conv-hg').hardGuardNotified, false);

    // Rise back >= 50% -> fires ONCE again
    pct = 50.5;
    const second = await evaluatePreInvocation(input, deps);
    assertPreInvocationContract(second);
    assert.ok(second.injectSteps[0].systemMessage.systemMessage.includes('[AUTO-COMPACT HARD_GUARD]'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// 5. Stop hook idle boundary guard
test('5. Stop hook idle boundary guard & prepare/compact daemon notifications', async () => {
  const tmp = makeTempWorkspace('agy-stop-');
  try {
    const artDir = join(tmp, 'art');
    const dataDir = join(tmp, 'data');
    mkdirSync(join(artDir, 'scratch'), { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const calls = [];
    const notifyDaemon = async (endpoint, payload) => {
      calls.push({ endpoint, payload });
      return { ok: true };
    };

    // Non-NO_TOOL_CALL or non-idle MUST return {} without notifying
    for (const bad of [
      { terminationReason: 'TOOL_CALL', fullyIdle: true },
      { terminationReason: 'NO_TOOL_CALL', fullyIdle: false },
      { terminationReason: 'NO_TOOL_CALL' },
    ]) {
      const res = await evaluateStop(
        { conversationId: 'conv-stop', artifactDirectoryPath: artDir, ...bad },
        {
          pluginDataDir: dataDir,
          getTelemetry: () => ({ usedPct: 90, promptTokens: 250000 }),
          notifyDaemon,
        }
      );
      assert.deepEqual(res, {});
    }
    assert.equal(calls.length, 0);

    // PREPARE band (25%..29.9%) -> /api/notify/prepare
    await evaluateStop(
      {
        conversationId: 'conv-stop',
        artifactDirectoryPath: artDir,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
      },
      {
        pluginDataDir: dataDir,
        getTelemetry: () => ({ usedPct: 27, promptTokens: 120000 }),
        notifyDaemon,
      }
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].endpoint, '/api/notify/prepare');
    assert.equal(calls[0].payload.band, 'PREPARE');

    // COMPACT_DUE band (>= 38%) -> /api/notify/compact
    await evaluateStop(
      {
        conversationId: 'conv-stop',
        artifactDirectoryPath: artDir,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
      },
      {
        pluginDataDir: dataDir,
        getTelemetry: () => ({ usedPct: 44, promptTokens: 180000 }),
        notifyDaemon,
      }
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[1].endpoint, '/api/notify/compact');
    assert.equal(calls[1].payload.band, 'COMPACT_DUE');
    assert.equal(calls[1].payload.async, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// 6. compressibleRatio < 0.20 suppresses in-place compaction + cooldown anti-loop + calibrated defaults
test('6. compressibleRatio < 0.20 suppression, cooldown anti-loop & calibrated defaults', async () => {
  // Low compressibleRatio (< 0.20) suppresses in-place compaction at COMPACT_DUE & HARD_GUARD
  const lowCompCompact = evaluatePolicy({
    telemetry: { usedPct: 44, promptTokens: 160000, compressibleRatio: 0.15 },
    state: {},
  });
  assert.equal(lowCompCompact.band, 'COMPACT_DUE');
  assert.equal(lowCompCompact.allowInPlaceCompact, false);
  assert.equal(lowCompCompact.preferHandoff, true);
  assert.equal(lowCompCompact.reason, 'low_compressible_ratio');

  const lowCompHard = evaluatePolicy({
    telemetry: { usedPct: 62, promptTokens: 182000, compressibleRatio: 0.12 },
    state: {},
  });
  assert.equal(lowCompHard.band, 'HARD_GUARD');
  assert.equal(lowCompHard.allowInPlaceCompact, false);
  assert.equal(lowCompHard.preferHandoff, true);

  // Moderate compressibleRatio (e.g. 0.25 at 33% usedPct) allows in-place compaction instead of forcing Tier 2
  const okCompCompact = evaluatePolicy({
    telemetry: { usedPct: 33, promptTokens: 140000, compressibleRatio: 0.25 },
    state: {},
  });
  assert.equal(okCompCompact.band, 'COMPACT_DUE');
  assert.equal(okCompCompact.allowInPlaceCompact, true);
  assert.equal(okCompCompact.preferHandoff, false);
  assert.equal(okCompCompact.reason, 'compact_due_pct');

  // Absolute token trigger at 155k even when percentage is below 30% (e.g., 840k context window)
  const absTokTrigger = evaluatePolicy({
    telemetry: { usedPct: 20, promptTokens: 160000, compressibleRatio: 0.45 },
    state: {},
  });
  assert.equal(absTokTrigger.band, 'COMPACT_DUE');
  assert.equal(absTokTrigger.reason, 'max_absolute_prompt_tokens');

  // maxConsecutiveCompactions = 5 (4 still in-place, 5 prefers handoff)
  const fourComp = evaluatePolicy({
    telemetry: { usedPct: 44, promptTokens: 180000, compressibleRatio: 0.45 },
    state: { consecutiveCompactions: 4 },
  });
  assert.equal(fourComp.preferHandoff, false);
  const fiveComp = evaluatePolicy({
    telemetry: { usedPct: 44, promptTokens: 180000, compressibleRatio: 0.45 },
    state: { consecutiveCompactions: 5 },
  });
  assert.equal(fiveComp.preferHandoff, true);

  // Cooldown anti-loop: < 15% drop (without checkpoint advance) -> low_drop_loop_guard + 5 min cooldown
  const t0 = 1_700_000_000_000;
  const stateAfterLowDrop = recordCompactionOutcome(
    { consecutiveCompactions: 1 },
    { beforePct: 36, afterPct: 30, nowMs: t0 }
  );
  assert.equal(stateAfterLowDrop.cooldownReason, 'low_drop_loop_guard');
  assert.equal(stateAfterLowDrop.cooldownUntilMs, t0 + 300000);
  assert.equal(stateAfterLowDrop.consecutiveCompactions, 1); // did not increment

  // When checkpointAdvanced=true before next LLM call refreshes gen_metadata, do NOT falsely flag low_drop_loop_guard
  const statePendingMeter = recordCompactionOutcome(
    { consecutiveCompactions: 1 },
    { beforePct: 40.37, afterPct: 41.54, checkpointAdvanced: true, estimatedAfterPct: 7.7, nowMs: t0 }
  );
  assert.equal(statePendingMeter.cooldownReason, 'post_compaction_pending_meter');
  assert.equal(statePendingMeter.consecutiveCompactions, 2);
  assert.equal(statePendingMeter.lastCompactionUsedPct, 7.7);
  assert.ok(statePendingMeter.lastDropPct > 30);

  // Forced compaction when already below estimated floor must not record negative lastDropPct
  const statePendingLowFloor = recordCompactionOutcome(
    { consecutiveCompactions: 1 },
    { beforePct: 6.5, afterPct: 6.6, checkpointAdvanced: true, estimatedAfterPct: 7.68, nowMs: t0 }
  );
  assert.equal(statePendingLowFloor.cooldownReason, 'post_compaction_pending_meter');
  assert.equal(statePendingLowFloor.lastCompactionUsedPct, 6.5);
  assert.equal(statePendingLowFloor.lastDropPct, 0);

  // Inside 5-min cooldown AND delta < 16% (30 -> 44) -> COOLDOWN
  const duringCooldown = evaluatePolicy({
    telemetry: { usedPct: 44, promptTokens: 168000, compressibleRatio: 0.5 },
    state: stateAfterLowDrop,
    nowMs: t0 + 150000,
  });
  assert.equal(duringCooldown.band, 'COOLDOWN');
  assert.equal(duringCooldown.shouldCompact, false);
  assert.equal(duringCooldown.shouldPrepare, false);

  // Inside 5-min cooldown BUT delta >= 16% (30 -> 46) -> breaks cooldown into COMPACT_DUE
  const breakCooldown = evaluatePolicy({
    telemetry: { usedPct: 46, promptTokens: 172000, compressibleRatio: 0.5 },
    state: stateAfterLowDrop,
    nowMs: t0 + 150000,
  });
  assert.equal(breakCooldown.band, 'COMPACT_DUE');
  assert.equal(breakCooldown.shouldCompact, true);

  // After 5-min cooldown expires -> exits cooldown even with small delta
  const afterCooldown = evaluatePolicy({
    telemetry: { usedPct: 44, promptTokens: 156000, compressibleRatio: 0.5 },
    state: stateAfterLowDrop,
    nowMs: t0 + 300001,
  });
  assert.equal(afterCooldown.band, 'COMPACT_DUE');
  assert.equal(afterCooldown.shouldCompact, true);
});

// 7. capsule-builder hard trimming <= 1200 tokens & Checkpoint one-shot [AUTO-COMPACT HYDRATE]
test('7. capsule-builder hard trim <= 1200 tokens & Checkpoint one-shot HYDRATE', async () => {
  const tmp = makeTempWorkspace('agy-cap-');
  try {
    const artDir = join(tmp, 'art');
    const dataDir = join(tmp, 'data');
    mkdirSync(dataDir, { recursive: true });

    const longSentence = 'Architecture constraint keep strict ESM built-ins and zero hardcoded paths. '.repeat(8);
    const transcriptLines = [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER', content: `Intent 1: ${longSentence}` }),
      JSON.stringify({ type: 'USER_INPUT', source: 'USER', content: `Intent 2: ${longSentence}` }),
      JSON.stringify({ type: 'USER_INPUT', source: 'USER', content: `Intent 3: ${longSentence}` }),
      JSON.stringify({ type: 'ERROR_MESSAGE', status: 'ERROR', error: `Err A: ${longSentence}` }),
      JSON.stringify({ type: 'ERROR_MESSAGE', status: 'ERROR', error: `Err B: ${longSentence}` }),
      JSON.stringify({ type: 'ERROR_MESSAGE', status: 'ERROR', error: `Err C: ${longSentence}` }),
      JSON.stringify({ type: 'ERROR_MESSAGE', status: 'ERROR', error: `Err D: ${longSentence}` }),
      JSON.stringify({ type: 'ERROR_MESSAGE', status: 'ERROR', error: `Err E: ${longSentence}` }),
    ];
    writeTranscriptLines(artDir, transcriptLines);

    const hugePinnedFacts = Array.from({ length: 10 }, (_, i) => ({
      fact: `Fact #${i}: ${longSentence}`,
      category: 'architecture',
      pinnedAt: '2026-12-22T00:00:00.000Z',
    }));

    const capsule = buildCapsule({
      conversationId: 'conv-cap-1',
      artifactDir: artDir,
      cwd: tmp,
      state: { pinnedFacts: hugePinnedFacts },
      maxTokens: 1200,
    });

    assert.ok(capsule.estimatedTokens <= 1200, `Expected <= 1200 tokens, got ${capsule.estimatedTokens}`);
    assert.ok(estimateTokens(JSON.stringify(capsule)) <= 1200);
    assert.ok(
      !JSON.stringify(capsule).includes('[object Object]'),
      'pinnedFacts object entries must not serialize as [object Object]'
    );

    // Add a checkpoint step to transcript and verify PreInvocation one-shot HYDRATE
    transcriptLines.push(JSON.stringify({ type: 'CORTEX_STEP_TYPE_CHECKPOINT', step_index: 12 }));
    writeTranscriptLines(artDir, transcriptLines);

    const hydrateOut = await evaluatePreInvocation(
      { conversationId: 'conv-cap-1', artifactDirectoryPath: artDir },
      { pluginDataDir: dataDir, getTelemetry: () => ({ usedPct: 35 }) }
    );
    assertPreInvocationContract(hydrateOut);
    const hydrateMsg = hydrateOut.injectSteps[0].systemMessage.systemMessage;
    assert.ok(hydrateMsg.includes('[AUTO-COMPACT HYDRATE]'));
    assert.ok(hydrateMsg.includes('Fact #'));

    // Repeat turn with same checkpointSig -> idempotent {}
    const repeatOut = await evaluatePreInvocation(
      { conversationId: 'conv-cap-1', artifactDirectoryPath: artDir },
      { pluginDataDir: dataDir, getTelemetry: () => ({ usedPct: 36 }) }
    );
    assert.deepEqual(repeatOut, {});

    // New checkpoint fires once again
    transcriptLines.push(JSON.stringify({ type: 'CHECKPOINT', step_index: 25 }));
    writeTranscriptLines(artDir, transcriptLines);
    const secondHydrate = await evaluatePreInvocation(
      { conversationId: 'conv-cap-1', artifactDirectoryPath: artDir },
      { pluginDataDir: dataDir, getTelemetry: () => ({ usedPct: 30 }) }
    );
    assertPreInvocationContract(secondHydrate);
    assert.ok(secondHydrate.injectSteps[0].systemMessage.systemMessage.includes('[AUTO-COMPACT HYDRATE]'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// 8. Tier 2 CreateConversation / UpdateConversation payload & headers + SessionStart pending handoff claim
test('8. Tier 2 CreateConversation & UpdateConversation payload/headers contract', async () => {
  const tmp = makeTempWorkspace('agy-t2-');
  const recorded = [];
  const lsServer = await startJsonServer(async ({ method, url, headers, body, res }) => {
    recorded.push({ method, url, headers, body });
    if (url.endsWith('/CreateConversation')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: { id: 'new-conv-uuid-9999' } }));
      return;
    }
    if (url.endsWith('/UpdateConversation')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unknown' }));
  });

  try {
    const dataDir = join(tmp, 'data');
    const oldCid = 'abcdef12-3456-7890-abcd-ef1234567890';
    const result = await executeTier2Handoff({
      conversationId: oldCid,
      artifactDir: join(tmp, 'old-art'),
      cwd: tmp,
      capsule: {
        conversationId: oldCid,
        createdAt: '2026-12-22T00:00:00.000Z',
        pinnedFacts: ['Use strict ProtoJSON output'],
      },
      policy: { archiveOnHandoff: true },
      title: 'Refactor Auth Flow [续 #1]',
      model: 'gemini-2.5-pro',
      projectId: 'proj-123',
      environmentId: 'env-456',
      consecutiveCount: 2,
      env: {
        ANTIGRAVITY_LS_ADDRESS: lsServer.address,
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret-token',
      },
      homeDir: tmp,
      pluginDataDir: dataDir,
    });

    assert.equal(result.ok, true);
    assert.equal(result.tier, 'tier2');
    assert.equal(result.newConversationId, 'new-conv-uuid-9999');
    assert.equal(result.oldConversationTagged, true);
    assert.equal(recorded.length, 2);

    const createReq = recorded[0];
    assert.equal(createReq.url, '/product.v1.ConversationService/CreateConversation');
    assert.equal(createReq.headers['content-type'], 'application/json');
    assert.equal(createReq.headers['connect-protocol-version'], '1');
    assert.equal(createReq.headers['x-antigravity-csrf-token'], 'csrf-secret-token');
    assert.equal(createReq.body.title, 'Refactor Auth Flow [续 #2]');
    assert.ok(createReq.body.tags.includes('auto-compacted'));
    assert.ok(createReq.body.tags.includes(`from:${oldCid.slice(0, 8)}`));
    assert.ok(Array.isArray(createReq.body.prompt) && createReq.body.prompt[0].text.includes('Context Capsule'));
    assert.equal(createReq.body.projectId, 'proj-123');
    assert.equal(createReq.body.environmentId, 'env-456');
    assert.equal(createReq.body.model, 'gemini-2.5-pro');

    const updateReq = recorded[1];
    assert.equal(updateReq.url, '/product.v1.ConversationService/UpdateConversation');
    assert.equal(updateReq.headers['content-type'], 'application/json');
    assert.equal(updateReq.headers['connect-protocol-version'], '1');
    assert.equal(updateReq.headers['x-antigravity-csrf-token'], 'csrf-secret-token');
    assert.equal(updateReq.body.conversationId, oldCid);
    assert.deepEqual(updateReq.body.annotations.tags, ['compacted-handoff']);
    assert.equal(updateReq.body.annotations.archived, true);

    // Verify SessionStart on new conversation claims pending-handoffs.json
    const newArtDir = join(tmp, 'new-art');
    mkdirSync(join(newArtDir, 'scratch'), { recursive: true });
    evaluateSessionStart(
      { conversationId: 'new-conv-uuid-9999', artifactDirectoryPath: newArtDir, cwd: tmp },
      { pluginDataDir: dataDir }
    );
    const boundState = readConvState(newArtDir, 'new-conv-uuid-9999');
    assert.equal(boundState.handoffBound, true);
    assert.equal(boundState.handoffFrom, oldCid);
  } finally {
    await lsServer.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// 9. Tier 1B CDP guard test: non-idle skips, non-empty composer skips safely & degrades to Tier 3
test('9. Tier 1B CDP guards (not_idle & non-empty composer -> Tier 3 fallback)', async () => {
  const tmp = makeTempWorkspace('agy-cdp-');
  try {
    const lockPath = join(tmp, 'cdp.lock');

    // Non-idle runState must skip
    const nonIdleRes = await executeTier1bCdp({
      conversationId: 'conv-cdp',
      lockPath,
      getRunState: async () => 'RUN_STATE_RUNNING',
      cdpImpl: () => {
        throw new Error('CDP should not be called when not idle');
      },
    });
    assert.equal(nonIdleRes.ok, false);
    assert.equal(nonIdleRes.skippedReason, 'not_idle');

    // Non-empty composer must skip without submitting
    let submitCalled = false;
    const nonEmptyRes = await executeTier1bCdp({
      conversationId: 'conv-cdp',
      lockPath,
      getRunState: async () => 'RUN_STATE_IDLE',
      cdpImpl: {
        inspectComposer: async () => ({ found: true, nonEmpty: true, textLength: 18 }),
        submitCompact: async () => {
          submitCalled = true;
          return { ok: true };
        },
        close: async () => {},
      },
    });
    assert.equal(nonEmptyRes.ok, false);
    assert.equal(nonEmptyRes.skippedReason, 'composer_not_empty');
    assert.equal(submitCalled, false);

    // Through executeCompaction: non-empty composer degrades to Tier 3 notice, NOT Tier 2 handoff
    let lsCalled = false;
    const compRes = await executeCompaction({
      conversationId: 'conv-cdp',
      telemetry: { usedPct: 82, compressibleRatio: 0.6 },
      capsule: { estimatedTokens: 450 },
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
      homeDir: tmp,
      appDataDir: tmp,
      lockPath,
      getRunState: async () => 'RUN_STATE_IDLE',
      fetchImpl: async () => {
        lsCalled = true;
        throw new Error('LS should not be called when composer_not_empty');
      },
      cdpImpl: {
        inspectComposer: async () => ({ found: true, nonEmpty: true, textLength: 9 }),
        submitCompact: async () => {
          submitCalled = true;
          return { ok: true };
        },
        close: async () => {},
      },
    });
    assert.equal(compRes.ok, true);
    assert.equal(compRes.tier, 'tier3');
    assert.equal(compRes.reason, 'composer_not_empty');
    assert.ok(compRes.inlineMarkdown.includes('82.0%'));
    assert.equal(lsCalled, false);
    assert.equal(submitCalled, false);

    // Through executeCompaction: not_idle degrades to Tier 3 notice, NOT Tier 2 handoff
    let notIdleLsCalled = false;
    const notIdleCompRes = await executeCompaction({
      conversationId: 'conv-cdp',
      telemetry: { usedPct: 48, compressibleRatio: 0.5 },
      capsule: { estimatedTokens: 320 },
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
      homeDir: tmp,
      appDataDir: tmp,
      lockPath,
      getRunState: async () => 'RUN_STATE_RUNNING',
      idleWaitMs: 0,
      fetchImpl: async () => {
        notIdleLsCalled = true;
        throw new Error('LS should not be called when not_idle');
      },
      cdpImpl: {
        inspectComposer: async () => ({ found: true, nonEmpty: false, textLength: 0 }),
        submitCompact: async () => ({ ok: true }),
        close: async () => {},
      },
    });
    assert.equal(notIdleCompRes.ok, true);
    assert.equal(notIdleCompRes.tier, 'tier3');
    assert.equal(notIdleCompRes.reason, 'not_idle');
    assert.equal(notIdleLsCalled, false);

    // Short-poll idle wait: transitions from RUN_STATE_RUNNING -> RUN_STATE_IDLE and submits /compact
    let pollCalls = 0;
    let polledSubmit = false;
    const polledRes = await executeTier1bCdp({
      conversationId: 'conv-cdp',
      lockPath,
      idleWaitMs: 600,
      idlePollIntervalMs: 15,
      getRunState: async () => {
        pollCalls += 1;
        return pollCalls >= 3 ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING';
      },
      cdpImpl: {
        inspectComposer: async () => ({ found: true, nonEmpty: false, textLength: 0 }),
        submitCompact: async (cmd) => {
          polledSubmit = cmd === '/compact';
          return { ok: true };
        },
        close: async () => {},
      },
    });
    assert.equal(polledRes.ok, true);
    assert.equal(polledRes.tier, 'tier1b');
    assert.equal(polledSubmit, true);
    assert.ok(pollCalls >= 3);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// 10. MCP server.mjs integration test wired with real sibling modules + real daemon + PreInvocation Tier 3
test('10. MCP server.mjs integration with real sibling modules & daemon', async () => {
  const tmp = makeTempWorkspace('agy-mcp-');
  let daemonHandle = null;
  const lsRequests = [];
  const lsServer = await startJsonServer(async ({ url, body, res }) => {
    lsRequests.push({ url, body });
    if (url.endsWith('/CreateConversation')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversation: { id: 'mcp-handoff-new-id' } }));
      return;
    }
    if (url.endsWith('/UpdateConversation')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  try {
    const artDir = join(tmp, 'art-mcp');
    const dataDir = join(tmp, 'daemon-data');
    const snapDir = join(tmp, '.gemini', 'antigravity', 'sidecar_data', 'agy-monitor', 'panel', 'data');
    mkdirSync(join(artDir, 'scratch'), { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(snapDir, { recursive: true });

    const cid = 'conv-mcp-1234';
    writeTranscriptLines(artDir, [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER', content: 'Verify MCP integration with real modules' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Testing real wiring', input_tokens: 150000 }),
    ]);

    const snapPath = join(snapDir, 'cli-status-snapshot.json');
    writeFileSync(
      snapPath,
      JSON.stringify({
        updatedAtMs: Date.now(),
        activeConversation: {
          cascadeId: cid,
          usedPct: 44.5,
          latestPromptTokens: 159000,
          isRunning: false,
          stepCount: 14,
        },
      }),
      'utf-8'
    );

    const testEnv = {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: '',
      ANTIGRAVITY_CSRF_TOKEN: '',
      APPDATA: tmp,
      AGY_AUTO_COMPACT_DATA_DIR: '',
      PLUGIN_DATA: '',
      AUTO_COMPACT_PLUGIN_DATA: dataDir,
      AGY_DIR: join(tmp, '.gemini', 'antigravity'),
    };

    daemonHandle = await startDaemon({
      port: 0,
      homeDir: tmp,
      pluginDataDir: dataDir,
      env: testEnv,
    });

    // JSON-RPC initialize & tools/list check
    const initResp = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    assert.equal(initResp.result.serverInfo.name, 'agy-auto-compact_capsule');
    const listResp = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual(
      listResp.result.tools.map((t) => t.name),
      TOOLS.map((t) => t.name)
    );

    const mcpDeps = {
      env: testEnv,
      homedir: () => tmp,
      pluginDataDir: dataDir,
      snapshotPath: snapPath,
    };

    // 1) compact_pin_fact
    const pin1 = await handleToolCall(
      'compact_pin_fact',
      { conversationId: cid, artifactDir: artDir, fact: 'Invariant: zero external npm deps', category: 'constraint' },
      mcpDeps
    );
    assert.equal(pin1.ok, true);
    assert.equal(pin1.pinnedFactsCount, 1);

    // Deduplicate identical fact
    const pinDup = await handleToolCall(
      'compact_pin_fact',
      { conversationId: cid, artifactDir: artDir, fact: 'Invariant: zero external npm deps' },
      mcpDeps
    );
    assert.equal(pinDup.pinnedFactsCount, 1);

    // 2) compact_status wired to real daemon + real telemetry/policyEngine
    const statusRes = await handleToolCall(
      'compact_status',
      { conversationId: cid, artifactDir: artDir, cwd: tmp },
      mcpDeps
    );
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.daemon.running, true);
    assert.equal(statusRes.watermark, 44.5);
    assert.equal(statusRes.hysteresisBand, 'COMPACT_DUE');
    assert.equal(statusRes.pinnedFactsCount, 1);
    assert.equal(statusRes.modulesLoaded.telemetry, true);
    assert.equal(statusRes.modulesLoaded.policyEngine, true);
    assert.equal(statusRes.modulesLoaded.common, true);
    assert.equal(statusRes.modulesLoaded.capsuleBuilder, true);
    assert.equal(statusRes.modulesLoaded.executor, true);

    // 3) compact_now via real capsule-builder + real executor (degrades to Tier 3 without LS/CDP)
    const compactRes = await handleToolCall(
      'compact_now',
      { conversationId: cid, artifactDir: artDir, cwd: tmp, force: true },
      mcpDeps
    );
    assert.equal(compactRes.ok, true);
    assert.equal(compactRes.tier, 'tier3');
    assert.ok(compactRes.tokenEstimate <= 1200);
    assert.ok(existsSync(compactRes.capsulePath));
    const savedCapsule = JSON.parse(readFileSync(compactRes.capsulePath, 'utf-8'));
    assert.ok(savedCapsule.pinnedFacts.includes('Invariant: zero external npm deps'));

    // Also verify daemon /api/notify/compact Tier 3 fallback queues pendingInlineNotice for PreInvocation
    const daemonCompactHttp = await fetch(`${daemonHandle.runtime.baseUrl}/api/notify/compact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: cid, artifactDir: artDir, cwd: tmp, force: true }),
    });
    assert.equal(daemonCompactHttp.ok, true);

    // Async Stop-hook notification returns 202 immediately without blocking Stop unwind
    const asyncCompactHttp = await fetch(`${daemonHandle.runtime.baseUrl}/api/notify/compact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: cid, artifactDir: artDir, cwd: tmp, force: true, async: true }),
    });
    assert.equal(asyncCompactHttp.status, 202);
    const asyncCompactJson = await asyncCompactHttp.json();
    assert.equal(asyncCompactJson.ok, true);
    assert.equal(asyncCompactJson.accepted, true);
    const queuedPre = await evaluatePreInvocation(
      { conversationId: cid, artifactDirectoryPath: artDir },
      { pluginDataDir: dataDir, agyDir: join(tmp, '.gemini', 'antigravity'), getTelemetry: () => ({ usedPct: 79.5 }) }
    );
    assertPreInvocationContract(queuedPre);
    assert.equal(queuedPre.injectSteps[0].systemMessage.systemMessage, '');
    assert.ok(queuedPre.injectSteps[0].systemMessage.metadata.user_markdown.includes('AGY Auto Compact'));

    // 4) compact_handoff wired to real executor.executeTier2Handoff against mock LS
    const handoffDeps = {
      ...mcpDeps,
      env: {
        ...testEnv,
        ANTIGRAVITY_LS_ADDRESS: lsServer.address,
        ANTIGRAVITY_CSRF_TOKEN: 'mcp-csrf-tok',
      },
    };
    const handoffRes = await handleToolCall(
      'compact_handoff',
      {
        conversationId: cid,
        artifactDir: artDir,
        cwd: tmp,
        title: 'MCP Handoff Session',
      },
      handoffDeps
    );
    assert.equal(handoffRes.ok, true);
    assert.equal(handoffRes.tier, 'tier2');
    assert.equal(handoffRes.newConversationId, 'mcp-handoff-new-id');
    assert.equal(lsRequests.length, 2);
  } finally {
    daemonHandle?.cleanup?.();
    await lsServer.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('11. Sidecar ANTIGRAVITY_SIDECAR_WEB_PORT binding, /preload.js, sendJson guard, and Hook policy sync', async () => {
  const tmp = mkdtempSync(join(os.tmpdir(), 'agy-ac-sidecar-port-policy-'));
  let daemonHandle = null;
  try {
    const probeSrv = http.createServer();
    await new Promise((r) => probeSrv.listen(0, '127.0.0.1', r));
    const targetPort = probeSrv.address().port;
    await new Promise((r) => probeSrv.close(r));

    // Seed an older policy.json at parent dataDir to verify daemon/data/policy.json wins by mtime
    savePolicy({ compactDuePct: 75, enabled: true }, tmp);
    const oldTime = new Date(Date.now() - 10000);
    utimesSync(join(tmp, 'policy.json'), oldTime, oldTime);

    const daemonDataDir = join(tmp, 'daemon', 'data');
    daemonHandle = await startDaemon({
      homeDir: tmp,
      pluginDataDir: daemonDataDir,
      env: { ...process.env, ANTIGRAVITY_SIDECAR_WEB_PORT: String(targetPort) },
    });
    assert.equal(daemonHandle.runtime.port, targetPort, 'must bind ANTIGRAVITY_SIDECAR_WEB_PORT');

    const preloadRes = await fetch(`http://127.0.0.1:${targetPort}/preload.js`);
    assert.equal(preloadRes.status, 200);
    assert.match(preloadRes.headers.get('content-type') || '', /javascript/i);
    const preloadBody = await preloadRes.text();
    assert.ok(preloadBody.length > 0);

    const saveRes = await fetch(`http://127.0.0.1:${targetPort}/api/policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ compactDuePct: 68, enabled: false }),
    });
    assert.equal(saveRes.status, 200);

    // Hook loading from parent dataDir must pick up the newer daemon/data/policy.json
    const loaded = loadPolicy(tmp);
    assert.equal(loaded.compactDuePct, 68);
    assert.equal(loaded.enabled, false);

    // Aborted client connection must not crash daemon (sendJson destroyed/writableEnded guard)
    const abortCtrl = new AbortController();
    const aborted = fetch(`http://127.0.0.1:${targetPort}/api/status`, { signal: abortCtrl.signal }).catch(() => null);
    abortCtrl.abort();
    await aborted;
    const healthRes = await fetch(`http://127.0.0.1:${targetPort}/health`);
    assert.equal(healthRes.status, 200);
  } finally {
    daemonHandle?.cleanup?.();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('12. Tier 2 handoff auto-rebinds active gemini-web-workflow thread via hub-runtime.json', async () => {
  const tmp = mkdtempSync(join(os.tmpdir(), 'agy-ac-workflow-rebind-'));
  const oldCid = 'old-wf-conv-1111-2222-3333-444444444444';
  const newCid = 'new-wf-conv-5555-6666-7777-888888888888';
  const hubToken = 'test-workflow-token-abcdef0123456789';
  const hubRequests = [];

  const lsSrv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url?.endsWith('/CreateConversation')) {
        res.end(JSON.stringify({ conversation: { id: newCid } }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });

  const hubSrv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const tokenHeader = req.headers['x-workflow-token'];
      if (tokenHeader !== hubToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }
      hubRequests.push({
        method: req.method,
        url: req.url,
        body: body ? JSON.parse(body) : null,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.method === 'GET' && req.url?.startsWith('/api/threads?')) {
        res.end(
          JSON.stringify({
            ok: true,
            threads: [
              {
                id: 'thread-completed-old',
                agyConversationId: oldCid,
                webChatPath: '/app/completed-chat',
                status: 'completed',
                updatedAt: '2026-12-22T01:00:00.000Z',
              },
              {
                id: 'thread-active-01',
                agyConversationId: oldCid,
                webChatPath: '/app/live-web-chat',
                status: 'active',
                updatedAt: '2026-12-22T05:00:00.000Z',
              },
            ],
          })
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/api/threads/link-agy') {
        const parsed = body ? JSON.parse(body) : {};
        res.end(
          JSON.stringify({
            ok: true,
            thread: {
              id: parsed.threadId,
              agyConversationId: parsed.agyConversationId,
              webChatPath: parsed.webChatPath,
            },
          })
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
    });
  });

  try {
    await new Promise((r) => lsSrv.listen(0, '127.0.0.1', r));
    await new Promise((r) => hubSrv.listen(0, '127.0.0.1', r));
    const lsPort = lsSrv.address().port;
    const hubPort = hubSrv.address().port;

    const wfDataDir = join(tmp, '.gemini', 'config', 'plugins', 'gemini-web-workflow', '.data');
    mkdirSync(wfDataDir, { recursive: true });
    writeFileSync(
      join(wfDataDir, 'hub-runtime.json'),
      JSON.stringify({ host: '127.0.0.1', port: hubPort, token: hubToken, pid: process.pid }),
      'utf8'
    );

    const res = await executeTier2Handoff({
      conversationId: oldCid,
      cwd: tmp,
      title: 'Workflow Paired Session',
      capsule: { pinnedFacts: ['keep web paired'] },
      homeDir: tmp,
      pluginDataDir: join(tmp, 'plugin-data'),
      env: {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-test-token',
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.tier, 'tier2');
    assert.equal(res.newConversationId, newCid);
    assert.equal(res.workflowRebound, true);
    assert.deepEqual(res.workflowRebind.threadIds, ['thread-active-01']);

    assert.equal(hubRequests.length, 2);
    assert.equal(hubRequests[0].method, 'GET');
    assert.ok(hubRequests[0].url.includes(`agyConversationId=${encodeURIComponent(oldCid)}`));
    assert.equal(hubRequests[1].method, 'POST');
    assert.equal(hubRequests[1].url, '/api/threads/link-agy');
    assert.equal(hubRequests[1].body.threadId, 'thread-active-01');
    assert.equal(hubRequests[1].body.agyConversationId, newCid);
    assert.equal(hubRequests[1].body.webChatPath, '/app/live-web-chat');
    assert.notEqual(hubRequests[1].body.createNew, true);

    // Graceful degradation when hub-runtime.json is absent: Tier 2 still succeeds cleanly
    const noHubTmp = mkdtempSync(join(os.tmpdir(), 'agy-ac-workflow-nohub-'));
    try {
      const noHubRes = await executeTier2Handoff({
        conversationId: oldCid,
        cwd: noHubTmp,
        title: 'Standalone Session',
        capsule: { pinnedFacts: [] },
        homeDir: noHubTmp,
        pluginDataDir: join(noHubTmp, 'plugin-data'),
        env: {
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
          ANTIGRAVITY_CSRF_TOKEN: 'csrf-test-token',
        },
      });
      assert.equal(noHubRes.ok, true);
      assert.equal(noHubRes.workflowRebound, false);
      assert.equal(noHubRes.workflowRebind.reason, 'hub_not_running');
    } finally {
      rmSync(noHubTmp, { recursive: true, force: true });
    }
  } finally {
    await new Promise((r) => lsSrv.close(r));
    await new Promise((r) => hubSrv.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('13. extractCleanUserIntent & scanTranscript strip USER_REQUEST, ADDITIONAL_METADATA, and SKILL noise', async () => {
  const tmp = makeTempWorkspace('agy-intent-');
  try {
    const artDir = join(tmp, 'art');
    const wrapped = [
      '<USER_REQUEST>实际需求：修复 capsule-builder 用户意图清洗逻辑</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'workspace: /tmp/demo',
      '<SKILL>大段展开的技能说明与工作流规范内容……</SKILL>',
      '</ADDITIONAL_METADATA>',
    ].join('\n');

    assert.equal(
      extractCleanUserIntent(wrapped),
      '实际需求：修复 capsule-builder 用户意图清洗逻辑'
    );

    const truncatedMeta = '<USER_REQUEST>第一行需求</USER_REQUEST>\n<ADDITIONAL_METADATA>未闭合的尾部元数据';
    assert.equal(extractCleanUserIntent(truncatedMeta), '第一行需求');

    const emptyAfterStrip = '<ADDITIONAL_METADATA>only metadata<SKILL>skill body</SKILL></ADDITIONAL_METADATA>';
    assert.equal(extractCleanUserIntent(emptyAfterStrip), '');

    writeTranscriptLines(artDir, [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER', content: emptyAfterStrip }),
      JSON.stringify({ type: 'USER_INPUT', source: 'USER', content: wrapped }),
    ]);

    const capsule = buildCapsule({
      conversationId: 'conv-intent-clean',
      artifactDir: artDir,
      cwd: tmp,
      state: {},
    });

    assert.deepEqual(capsule.recentUserIntents, ['实际需求：修复 capsule-builder 用户意图清洗逻辑']);
    const serialized = JSON.stringify(capsule.recentUserIntents);
    assert.ok(!serialized.includes('<USER_REQUEST>'));
    assert.ok(!serialized.includes('<ADDITIONAL_METADATA>'));
    assert.ok(!serialized.includes('<SKILL>'));
    assert.ok(!serialized.includes('大段展开'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('14. compressibleRatio uses current context (not 1M window) so 200k/1M triggers Tier 1B instead of Handoff', async () => {
  const tmp = makeTempWorkspace('agy-ratio-');
  try {
    // 1M window, 200k promptTokens (30k static + 170k dynamic): compressibleRatio = 170k/200k = 0.85 >= 0.20
    const metrics = computeChannelMetrics(
      { systemPrompt: 20000, systemTools: 10000, userInput: 20000, assistant: 50000, toolResults: 100000 },
      1000000,
      200000
    );
    assert.ok(metrics.compressibleRatio >= 0.84 && metrics.compressibleRatio <= 0.86, `got ${metrics.compressibleRatio}`);
    assert.ok(metrics.compressibleRatioOfWindow >= 0.16 && metrics.compressibleRatioOfWindow <= 0.18);

    const decision = evaluatePolicy({
      telemetry: { usedPct: 20, promptTokens: 200000, compressibleRatio: metrics.compressibleRatio },
      state: {},
      policy: DEFAULT_POLICY,
    });
    assert.equal(decision.band, 'COMPACT_DUE');
    assert.equal(decision.allowInPlaceCompact, true);
    assert.equal(decision.action, 'compact');

    // Through executeCompaction: must invoke Tier 1B CDP instead of jumping to Tier 2 Handoff
    let cdpCalled = false;
    let lsCalled = false;
    const lockPath = join(tmp, 'cdp.lock');
    const execRes = await executeCompaction({
      conversationId: 'conv-1m-compact',
      telemetry: { usedPct: 20, promptTokens: 200000, compressibleRatio: metrics.compressibleRatio },
      state: {},
      policy: DEFAULT_POLICY,
      capsule: { estimatedTokens: 300 },
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
      homeDir: tmp,
      appDataDir: tmp,
      lockPath,
      getRunState: async () => 'RUN_STATE_IDLE',
      fetchImpl: async () => {
        lsCalled = true;
        throw new Error('Tier 2 Handoff must not be called when Tier 1B succeeds');
      },
      cdpImpl: {
        inspectComposer: async () => ({ found: true, nonEmpty: false, textLength: 0 }),
        submitCompact: async () => {
          cdpCalled = true;
          return { ok: true };
        },
        close: async () => {},
      },
    });
    assert.equal(execRes.ok, true);
    assert.equal(execRes.tier, 'tier1b');
    assert.equal(cdpCalled, true);
    assert.equal(lsCalled, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('15. Tier 1B CDP uses trusted Input.insertText/dispatchKeyEvent and background iframe without hijacking foreground tab', async () => {
  const tmp = makeTempWorkspace('agy-cdp-bg-');
  try {
    const lockPath = join(tmp, 'cdp.lock');

    // 1) No localhost Antigravity host page at all -> target_conversation_not_open (never hijack unrelated data:/external page)
    const noMatchRes = await executeTier1bCdp({
      conversationId: 'bg-conv-id-1111',
      devToolsPort: 49999,
      lockPath,
      getRunState: async () => 'RUN_STATE_IDLE',
      fetchImpl: async () => ({
        ok: true,
        json: async () => [
          {
            type: 'page',
            title: 'Blank Splash',
            url: 'data:text/html,<html></html>',
            webSocketDebuggerUrl: 'ws://127.0.0.1:49999/devtools/page/1',
          },
        ],
      }),
    });
    assert.equal(noMatchRes.ok, false);
    assert.equal(noMatchRes.skippedReason, 'target_conversation_not_open');

    // 2) Trusted CDP Input.insertText + typeahead click + send button path (works on unfocused/background Electron window)
    const cdpCommands = [];
    const cdpRes = await executeTier1bCdp({
      conversationId: 'bg-window-conv-2222',
      lockPath,
      getRunState: async () => 'RUN_STATE_IDLE',
      cdpImpl: {
        send: async (method, params) => {
          cdpCommands.push({ method, params });
          return {};
        },
        evaluate: async (expr) => {
          if (expr.includes('INSPECT_COMPOSER') || expr.includes('textLength')) {
            return { found: true, selector: '[data-testid="agent-input-box"] [data-lexical-editor="true"]', nonEmpty: false, textLength: 0 };
          }
          if (expr.includes('composer_missing')) return { ok: true };
          if (expr.includes('typeahead-item-')) return { clicked: true, matched: 'compact' };
          if (expr.includes('input-send-button')) return { clicked: false };
          return { ok: true };
        },
        close: async () => {},
      },
    });
    assert.equal(cdpRes.ok, true);
    assert.equal(cdpRes.tier, 'tier1b');
    assert.ok(cdpCommands.some((c) => c.method === 'Input.insertText' && c.params?.text === '/compact'));
    assert.ok(cdpCommands.some((c) => c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'rawKeyDown' && c.params?.key === 'Enter'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('16. Stop & PreInvocation trigger for background conversations when snapshot belongs to another foreground tab', async () => {
  const tmp = makeTempWorkspace('agy-bg-hook-');
  try {
    const agyDir = join(tmp, '.gemini', 'antigravity');
    const dataDir = join(tmp, 'data');
    const artDir = join(tmp, 'brain', 'bg-conv-777');
    mkdirSync(join(agyDir, 'sidecar_data', 'agy-monitor', 'panel', 'data'), { recursive: true });
    mkdirSync(join(artDir, 'scratch'), { recursive: true });

    // Foreground cli-status-snapshot.json points to a DIFFERENT conversation
    writeFileSync(
      join(agyDir, 'sidecar_data', 'agy-monitor', 'panel', 'data', 'cli-status-snapshot.json'),
      JSON.stringify({
        updatedAtMs: Date.now(),
        activeConversation: { cascadeId: 'other-foreground-conv', usedPct: 10, latestPromptTokens: 20000 },
      })
    );

    // Background conversation has transcript with 130k input_tokens (65% of 200k fallback -> >= compactDuePct 38% & hardGuardPct 56%)
    writeTranscriptLines(artDir, [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER', content: 'Background task prompt' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Working...', input_tokens: 130000, output_tokens: 500 }),
    ]);

    // 1) PreInvocation triggers HARD_GUARD even though foreground snapshot is another conversation
    const preOut = await evaluatePreInvocation(
      { conversationId: 'bg-conv-777', artifactDirectoryPath: artDir },
      { agyDir, pluginDataDir: dataDir }
    );
    assertPreInvocationContract(preOut);
    assert.ok(
      preOut.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('[AUTO-COMPACT HARD_GUARD]'),
      'Expected HARD_GUARD for background conversation via fallback telemetry'
    );

    // 2) Stop triggers /api/notify/compact even though foreground snapshot is another conversation
    const calls = [];
    await evaluateStop(
      {
        conversationId: 'bg-conv-777',
        artifactDirectoryPath: artDir,
        cwd: tmp,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
      },
      {
        agyDir,
        pluginDataDir: dataDir,
        notifyDaemon: async (endpoint, payload) => {
          calls.push({ endpoint, payload });
        },
      }
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].endpoint, '/api/notify/compact');
    assert.equal(calls[0].payload.conversationId, 'bg-conv-777');
    assert.equal(calls[0].payload.async, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('17. Hooks discover daemon-runtime.json & policy.json under plugin_data/agy-auto-compact when PLUGIN_DATA env is unset', async () => {
  const tmp = makeTempWorkspace('agy-pdata-');
  const prevAgyDir = process.env.AGY_DIR;
  const prevPluginData = process.env.PLUGIN_DATA;
  const prevAutoData = process.env.AUTO_COMPACT_PLUGIN_DATA;
  const prevLegacyData = process.env.AGY_AUTO_COMPACT_DATA_DIR;
  try {
    const fakeAgyDir = join(tmp, '.gemini', 'antigravity');
    const pluginDataDir = join(fakeAgyDir, 'plugin_data', 'agy-auto-compact');
    mkdirSync(pluginDataDir, { recursive: true });
    writeFileSync(
      join(pluginDataDir, 'daemon-runtime.json'),
      JSON.stringify({ pid: process.pid, port: 61418, baseUrl: 'http://127.0.0.1:61418', startedAtMs: Date.now() })
    );
    writeFileSync(
      join(pluginDataDir, 'policy.json'),
      JSON.stringify({ enabled: true, mode: 'auto', preparePct: 31, compactDuePct: 39, hardGuardPct: 57 })
    );

    process.env.AGY_DIR = fakeAgyDir;
    delete process.env.PLUGIN_DATA;
    delete process.env.AUTO_COMPACT_PLUGIN_DATA;
    delete process.env.AGY_AUTO_COMPACT_DATA_DIR;

    const { readDaemonRuntime } = await import(pathToFileURL(join(PLUGIN_ROOT, 'hooks', 'common.mjs')).href);
    const rt = readDaemonRuntime();
    assert.ok(rt, 'readDaemonRuntime must find plugin_data/agy-auto-compact/daemon-runtime.json');
    assert.equal(rt.port, 61418);

    const pol = loadPolicy();
    assert.equal(pol.compactDuePct, 39);
  } finally {
    if (prevAgyDir === undefined) delete process.env.AGY_DIR;
    else process.env.AGY_DIR = prevAgyDir;
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    if (prevAutoData === undefined) delete process.env.AUTO_COMPACT_PLUGIN_DATA;
    else process.env.AUTO_COMPACT_PLUGIN_DATA = prevAutoData;
    if (prevLegacyData === undefined) delete process.env.AGY_AUTO_COMPACT_DATA_DIR;
    else process.env.AGY_AUTO_COMPACT_DATA_DIR = prevLegacyData;
    rmSync(tmp, { recursive: true, force: true });
  }
});

let passed = 0;
let failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    passed += 1;
    console.log(`PASS: ${t.name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${t.name}`);
    console.error(err?.stack || err);
  }
}

console.log(`\nSummary: ${passed}/${tests.length} passed, ${failed} failed.`);
if (failed > 0) process.exitCode = 1;
