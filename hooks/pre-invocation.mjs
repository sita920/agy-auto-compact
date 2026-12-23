import {
  formatHydrateText,
  isMainModule,
  isSubagentTranscript,
  loadPolicy,
  readCapsule,
  readCliStatusSnapshot,
  readConvState,
  readStdin,
  scanTranscriptCheckpoints,
  writeConvStateAtomic,
  writeJsonOut,
} from './common.mjs';
import { collectTelemetry } from '../sidecars/daemon/telemetry.mjs';

function buildInjectResponse(systemMessageObj) {
  return {
    injectSteps: [
      {
        systemMessage: systemMessageObj,
      },
    ],
    terminationBehavior: '',
  };
}

function finalizePreInvocation(input, deps, telemetry) {
  const artifactDir = typeof input?.artifactDirectoryPath === 'string'
    ? input.artifactDirectoryPath
    : (typeof input?.artifactDir === 'string' ? input.artifactDir : '');
  const conversationId = String(input?.conversationId || input?.cascadeId || '').trim();
  const policyFn = deps.loadPolicy || loadPolicy;
  const policy = policyFn(deps.pluginDataDir);
  if (!policy.enabled) {
    return {};
  }

  const state = readConvState(artifactDir, conversationId);
  const scanFn = deps.scanCheckpoints || scanTranscriptCheckpoints;
  const scanned = scanFn(artifactDir);
  const rawCheckpointSig = String(scanned?.checkpointSig || telemetry?.checkpointSig || '');
  const checkpointSig = rawCheckpointSig && !rawCheckpointSig.startsWith('0:') ? rawCheckpointSig : '';

  // 1. Checkpoint hydration (strictly once per checkpointSig)
  if (checkpointSig && checkpointSig !== (state.lastHydratedCheckpointSig || '')) {
    state.lastHydratedCheckpointSig = checkpointSig;
    const capsuleFn = deps.readCapsule || readCapsule;
    const capsule = capsuleFn(artifactDir);
    try {
      writeConvStateAtomic(artifactDir, conversationId, state);
    } catch {
      // non-fatal
    }
    if (capsule) {
      return buildInjectResponse({
        systemMessage: formatHydrateText(capsule),
      });
    }
    return {};
  }

  // 2. Consume pending Tier 3 zero-token UI notice if queued
  if (state.pendingInlineNotice) {
    const noticeText = String(state.pendingInlineNotice);
    state.pendingInlineNotice = null;
    try {
      writeConvStateAtomic(artifactDir, conversationId, state);
    } catch {
      // non-fatal
    }
    if (noticeText) {
      return buildInjectResponse({
        systemMessage: '',
        metadata: {
          user_markdown: noticeText,
        },
      });
    }
    return {};
  }

  // 3. HARD_GUARD transition check
  if (telemetry && Number.isFinite(Number(telemetry.usedPct))) {
    const usedPct = Number(telemetry.usedPct);
    const hardGuardPct = Number(policy.hardGuardPct) || 60;
    const preparePct = Number(policy.preparePct) || 32;
    const compactDuePct = Number(policy.compactDuePct) || 40;

    if (usedPct >= hardGuardPct) {
      if (!state.hardGuardNotified) {
        state.hardGuardNotified = true;
        state.lastBand = 'HARD_GUARD';
        try {
          writeConvStateAtomic(artifactDir, conversationId, state);
        } catch {
          // non-fatal
        }
        return buildInjectResponse({
          systemMessage: `[AUTO-COMPACT HARD_GUARD] Context usage is >=${hardGuardPct}%. Please finish the current step cleanly and yield so automatic compaction can run.`,
        });
      }
    } else if (usedPct < hardGuardPct - 5 && state.hardGuardNotified) {
      state.hardGuardNotified = false;
      state.lastBand = usedPct >= compactDuePct
        ? 'COMPACT_DUE'
        : usedPct >= preparePct
          ? 'PREPARE'
          : 'NORMAL';
      try {
        writeConvStateAtomic(artifactDir, conversationId, state);
      } catch {
        // non-fatal
      }
      return {};
    }
  }

  return {};
}

export function evaluatePreInvocation(input, deps = {}) {
  const artifactDir = typeof input?.artifactDirectoryPath === 'string'
    ? input.artifactDirectoryPath
    : (typeof input?.artifactDir === 'string' ? input.artifactDir : '');

  if (isSubagentTranscript(artifactDir)) {
    return {};
  }

  const conversationId = String(input?.conversationId || input?.cascadeId || '').trim();
  let telemetryResult = deps.getTelemetry
    ? deps.getTelemetry(input)
    : readCliStatusSnapshot(conversationId, { maxAgeMs: 15000, agyDir: deps.agyDir });

  // Background conversation fallback: cli-status-snapshot.json only tracks the foreground activeConversation.
  if (!telemetryResult && !deps.getTelemetry && (conversationId || artifactDir)) {
    try {
      const fallback = collectTelemetry({
        conversationId,
        artifactDir,
        agyDir: deps.agyDir,
      });
      if (fallback && fallback.source !== 'none') {
        telemetryResult = fallback;
      }
    } catch {
      // non-fatal
    }
  }

  if (telemetryResult && typeof telemetryResult.then === 'function') {
    return telemetryResult.then((resolved) => finalizePreInvocation(input, deps, resolved));
  }
  return finalizePreInvocation(input, deps, telemetryResult);
}

async function main() {
  const raw = (await readStdin()).trim();
  if (!raw) {
    writeJsonOut({});
    return;
  }
  const input = JSON.parse(raw);
  const res = await evaluatePreInvocation(input);
  writeJsonOut(res);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main().catch(() => {
    writeJsonOut({});
  });
}
