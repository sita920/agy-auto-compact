export const DEFAULT_POLICY = Object.freeze({
  enabled: true,
  mode: 'auto',
  preparePct: 55,
  compactDuePct: 75,
  hardGuardPct: 88,
  maxAbsolutePromptTokens: 320000,
  minCompressibleRatio: 0.30,
  cooldownMs: 600000,
  cooldownDeltaPct: 12,
  minDropPct: 10,
  maxConsecutiveCompactions: 3,
  archiveOnHandoff: false,
  tierPreference: ['tier1a', 'tier1b', 'tier2', 'tier3'],
});

const VALID_MODES = new Set(['auto', 'assist', 'handoff']);
const VALID_TIERS = new Set(['tier1a', 'tier1b', 'tier2', 'tier3']);

function clampNumber(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizePolicy(raw = {}, base = DEFAULT_POLICY) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fallback = base && typeof base === 'object' ? { ...DEFAULT_POLICY, ...base } : { ...DEFAULT_POLICY };

  const preparePct = clampNumber(src.preparePct, fallback.preparePct, 10, 95);
  const compactDuePct = clampNumber(src.compactDuePct, fallback.compactDuePct, preparePct + 1, 98);
  const hardGuardPct = clampNumber(src.hardGuardPct, fallback.hardGuardPct, compactDuePct + 1, 99);

  const tierPreference = Array.isArray(src.tierPreference)
    ? src.tierPreference.filter((t) => VALID_TIERS.has(t))
    : [...fallback.tierPreference];

  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : fallback.enabled,
    mode: VALID_MODES.has(src.mode) ? src.mode : fallback.mode,
    preparePct,
    compactDuePct,
    hardGuardPct,
    maxAbsolutePromptTokens: clampNumber(src.maxAbsolutePromptTokens, fallback.maxAbsolutePromptTokens, 10000, 2000000),
    minCompressibleRatio: clampNumber(src.minCompressibleRatio, fallback.minCompressibleRatio, 0, 1),
    cooldownMs: clampNumber(src.cooldownMs, fallback.cooldownMs, 0, 86400000),
    cooldownDeltaPct: clampNumber(src.cooldownDeltaPct, fallback.cooldownDeltaPct, 0, 100),
    minDropPct: clampNumber(src.minDropPct, fallback.minDropPct, 0, 100),
    maxConsecutiveCompactions: Math.floor(clampNumber(src.maxConsecutiveCompactions, fallback.maxConsecutiveCompactions, 1, 20)),
    archiveOnHandoff: typeof src.archiveOnHandoff === 'boolean' ? src.archiveOnHandoff : fallback.archiveOnHandoff,
    tierPreference: tierPreference.length > 0 ? tierPreference : [...DEFAULT_POLICY.tierPreference],
  };
}

/**
 * Hysteresis state machine evaluating context watermark telemetry against policy thresholds.
 */
export function evaluatePolicy({ telemetry = {}, state = {}, policy = DEFAULT_POLICY, nowMs = Date.now() } = {}) {
  const p = { ...DEFAULT_POLICY, ...(policy || {}) };
  const s = state || {};
  const usedPct = Number(telemetry?.usedPct) || 0;
  const promptTokens = Number(telemetry?.promptTokens) || 0;
  const consecutiveCompactions = Number(s.consecutiveCompactions) || 0;

  if (!p.enabled) {
    return {
      band: 'DISABLED',
      action: 'none',
      shouldPrepare: false,
      shouldCompact: false,
      allowInPlaceCompact: false,
      preferHandoff: false,
      reason: 'policy_disabled',
      usedPct,
      promptTokens,
    };
  }

  const cooldownUntilMs = Number(s.cooldownUntilMs) || 0;
  const lastCompactionUsedPct = Number(s.lastCompactionUsedPct) || 0;
  if (cooldownUntilMs > nowMs && usedPct - lastCompactionUsedPct < p.cooldownDeltaPct) {
    return {
      band: 'COOLDOWN',
      action: 'none',
      shouldPrepare: false,
      shouldCompact: false,
      allowInPlaceCompact: false,
      preferHandoff: false,
      reason: s.cooldownReason || 'cooldown_active',
      cooldownRemainingMs: cooldownUntilMs - nowMs,
      usedPct,
      promptTokens,
    };
  }

  const compressibleKnown = telemetry?.compressibleRatio !== null && telemetry?.compressibleRatio !== undefined;
  const lowCompressible = compressibleKnown && Number(telemetry.compressibleRatio) < p.minCompressibleRatio;
  const preferHandoff = consecutiveCompactions >= p.maxConsecutiveCompactions;

  if (usedPct >= p.hardGuardPct) {
    if (lowCompressible) {
      return {
        band: 'HARD_GUARD',
        action: 'suggest_or_handoff',
        shouldPrepare: true,
        shouldCompact: true,
        allowInPlaceCompact: false,
        preferHandoff: true,
        reason: 'low_compressible_ratio',
        usedPct,
        promptTokens,
      };
    }
    return {
      band: 'HARD_GUARD',
      action: preferHandoff ? 'handoff' : 'compact',
      shouldPrepare: true,
      shouldCompact: true,
      allowInPlaceCompact: true,
      preferHandoff,
      reason: preferHandoff ? 'max_consecutive_compactions' : 'hard_guard_pct',
      usedPct,
      promptTokens,
    };
  }

  if (usedPct >= p.compactDuePct || promptTokens >= p.maxAbsolutePromptTokens) {
    if (lowCompressible) {
      return {
        band: 'COMPACT_DUE',
        action: 'suggest_or_handoff',
        shouldPrepare: true,
        shouldCompact: true,
        allowInPlaceCompact: false,
        preferHandoff: true,
        reason: 'low_compressible_ratio',
        usedPct,
        promptTokens,
      };
    }
    return {
      band: 'COMPACT_DUE',
      action: preferHandoff ? 'handoff' : 'compact',
      shouldPrepare: true,
      shouldCompact: true,
      allowInPlaceCompact: true,
      preferHandoff,
      reason: preferHandoff
        ? 'max_consecutive_compactions'
        : usedPct >= p.compactDuePct
          ? 'compact_due_pct'
          : 'max_absolute_prompt_tokens',
      usedPct,
      promptTokens,
    };
  }

  if (usedPct >= p.preparePct) {
    return {
      band: 'PREPARE',
      action: 'prepare',
      shouldPrepare: true,
      shouldCompact: false,
      allowInPlaceCompact: false,
      preferHandoff: false,
      reason: 'prepare_pct',
      usedPct,
      promptTokens,
    };
  }

  return {
    band: 'NORMAL',
    action: 'none',
    shouldPrepare: false,
    shouldCompact: false,
    allowInPlaceCompact: false,
    preferHandoff: false,
    reason: 'normal',
    usedPct,
    promptTokens,
  };
}

/**
 * Record compaction result, apply cooldown window, and detect low-drop compaction loops.
 */
export function recordCompactionOutcome(state = {}, { beforePct, afterPct, nowMs = Date.now(), policy = DEFAULT_POLICY } = {}) {
  const p = { ...DEFAULT_POLICY, ...(policy || {}) };
  const prev = state || {};
  const before = Number(beforePct) || 0;
  const after = Number(afterPct) || 0;
  const dropPct = before - after;
  const lowDrop = dropPct < p.minDropPct;
  const prevConsecutive = Number(prev.consecutiveCompactions) || 0;

  return {
    ...prev,
    lastCompactionAtMs: nowMs,
    lastCompactionUsedPct: after,
    lastDropPct: dropPct,
    cooldownUntilMs: nowMs + p.cooldownMs,
    cooldownReason: lowDrop ? 'low_drop_loop_guard' : 'post_compaction',
    consecutiveCompactions: lowDrop ? prevConsecutive : prevConsecutive + 1,
  };
}
