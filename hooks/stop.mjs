import {
  isMainModule,
  isSubagentTranscript,
  loadPolicy,
  notifyDaemon,
  readCliStatusSnapshot,
  readConvState,
  readStdin,
  writeConvStateAtomic,
  writeJsonOut,
} from './common.mjs';
import { collectTelemetry } from '../sidecars/daemon/telemetry.mjs';

export async function evaluateStop(input, deps = {}) {
  const artifactDir = typeof input?.artifactDirectoryPath === 'string'
    ? input.artifactDirectoryPath
    : (typeof input?.artifactDir === 'string' ? input.artifactDir : '');

  if (isSubagentTranscript(artifactDir)) {
    return {};
  }

  // Strict idle boundary guard: only evaluate compaction triggers when truly idle
  if (input?.terminationReason !== 'NO_TOOL_CALL' || input?.fullyIdle !== true) {
    return {};
  }

  const policyFn = deps.loadPolicy || loadPolicy;
  const policy = policyFn(deps.pluginDataDir);
  if (!policy.enabled) {
    return {};
  }

  const conversationId = String(input?.conversationId || input?.cascadeId || '').trim();
  const cwd = typeof input?.cwd === 'string' ? input.cwd : (typeof input?.workspacePath === 'string' ? input.workspacePath : '');

  let telemetry = deps.getTelemetry
    ? await deps.getTelemetry(input)
    : readCliStatusSnapshot(conversationId, { maxAgeMs: 15000, agyDir: deps.agyDir });

  // Background conversation fallback: cli-status-snapshot.json only tracks the foreground activeConversation.
  // Fall back to read-only SQLite / transcript telemetry so background sessions trigger identically.
  if (!telemetry && !deps.getTelemetry && (conversationId || artifactDir)) {
    try {
      const fallback = collectTelemetry({
        conversationId,
        artifactDir,
        agyDir: deps.agyDir,
      });
      if (fallback && fallback.source !== 'none') {
        telemetry = fallback;
      }
    } catch {
      // non-fatal
    }
  }

  if (!telemetry || typeof telemetry !== 'object') {
    return {};
  }

  const hasUsedPct = telemetry.usedPct !== null && telemetry.usedPct !== undefined && Number.isFinite(Number(telemetry.usedPct));
  const usedPct = hasUsedPct ? Number(telemetry.usedPct) : 0;
  const promptTokens = Number(telemetry.promptTokens ?? telemetry.latestPromptTokens ?? telemetry.totalTokens ?? 0);
  const validPromptTokens = Number.isFinite(promptTokens) ? promptTokens : 0;

  const isCompactDue =
    (hasUsedPct && usedPct >= Number(policy.compactDuePct)) ||
    (validPromptTokens > 0 && validPromptTokens >= Number(policy.maxAbsolutePromptTokens));
  const isPrepare = !isCompactDue && hasUsedPct && usedPct >= Number(policy.preparePct);

  const notifyFn = deps.notifyDaemon || notifyDaemon;
  const state = readConvState(artifactDir, conversationId);

  if (isCompactDue) {
    state.lastBand = 'COMPACT_DUE';
    try {
      writeConvStateAtomic(artifactDir, conversationId, state);
    } catch {
      // non-fatal
    }
    try {
      await notifyFn(
        '/api/notify/compact',
        {
          conversationId,
          artifactDir,
          cwd,
          usedPct: hasUsedPct ? usedPct : null,
          promptTokens: validPromptTokens,
          band: 'COMPACT_DUE',
          async: true,
        },
        { pluginDataDir: deps.pluginDataDir }
      );
    } catch {
      // never throw from Stop hook
    }
    return {};
  }

  if (isPrepare) {
    state.lastBand = 'PREPARE';
    try {
      writeConvStateAtomic(artifactDir, conversationId, state);
    } catch {
      // non-fatal
    }
    try {
      await notifyFn(
        '/api/notify/prepare',
        {
          conversationId,
          artifactDir,
          cwd,
          usedPct,
          promptTokens: validPromptTokens,
          band: 'PREPARE',
        },
        { pluginDataDir: deps.pluginDataDir }
      );
    } catch {
      // never throw from Stop hook
    }
    return {};
  }

  if (hasUsedPct && state.lastBand !== 'NORMAL') {
    state.lastBand = 'NORMAL';
    if (usedPct < Number(policy.hardGuardPct) - 5) {
      state.hardGuardNotified = false;
    }
    try {
      writeConvStateAtomic(artifactDir, conversationId, state);
    } catch {
      // non-fatal
    }
  }

  return {};
}

async function main() {
  const raw = (await readStdin()).trim();
  if (!raw) {
    writeJsonOut({});
    return;
  }
  const input = JSON.parse(raw);
  const res = await evaluateStop(input);
  writeJsonOut(res);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main().catch(() => {
    writeJsonOut({});
  });
}
