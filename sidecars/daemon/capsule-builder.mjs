import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const CJK_CHAR_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\uac00-\ud7af]/;
const SYSTEM_NOISE_RE = /<SYSTEM_MESSAGE>|\[HY-EXECUTOR\]|\[Message\]\s+timestamp=/i;

/**
 * Conservative CJK-aware token estimator: ASCII/4 + CJK/1.5 (rounded up).
 */
export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let cjkCount = 0;
  for (let i = 0; i < text.length; i++) {
    if (CJK_CHAR_RE.test(text[i])) cjkCount += 1;
  }
  const nonCjkCount = text.length - cjkCount;
  return Math.ceil(cjkCount / 1.5 + nonCjkCount / 4);
}

function truncateText(text, maxChars) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length <= maxChars ? s : `${s.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * Extract clean user intent by unwrapping `<USER_REQUEST>` and stripping metadata/skill noise.
 */
export function extractCleanUserIntent(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  let text = raw;
  const userReqMatches = [...text.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi)];
  if (userReqMatches.length > 0) {
    text = userReqMatches.map((m) => m[1]).join('\n');
  }
  text = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<SKILL>[\s\S]*?<\/SKILL>/gi, ' ')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/gi, ' ')
    .replace(/<SKILL>[\s\S]*$/gi, ' ')
    .replace(/<\/?USER_REQUEST>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text;
}

function readGitLines(cwd, args, timeoutMs) {
  if (!cwd || !existsSync(cwd)) return null;
  try {
    const out = execFileSync('git', args, {
      cwd,
      timeout: timeoutMs,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    return String(out || '')
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean);
  } catch {
    return null;
  }
}

function collectWorkspaceTruth(cwd, gitTimeoutMs) {
  const statusLines = readGitLines(cwd, ['status', '--short'], gitTimeoutMs);
  if (statusLines === null) {
    return { isGitRepo: false, statusShort: [], diffStat: [] };
  }
  const diffLines = readGitLines(cwd, ['diff', '--stat'], gitTimeoutMs) || [];

  const maxLines = 30;
  const statusShort = statusLines.slice(0, Math.min(20, maxLines));
  const remaining = Math.max(0, maxLines - statusShort.length);
  const diffStat = diffLines.slice(0, remaining);

  return {
    isGitRepo: true,
    statusShort,
    diffStat,
  };
}

function extractEntryText(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const raw = entry.content ?? entry.text ?? entry.message ?? '';
  if (typeof raw === 'string') return raw;
  try {
    return JSON.stringify(raw);
  } catch {
    return '';
  }
}

function scanTranscript(artifactDir) {
  const empty = { recentUserIntents: [], recentErrorsAndConstraints: [] };
  if (!artifactDir) return empty;
  const transcriptPath = join(artifactDir, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(transcriptPath)) return empty;

  let raw = '';
  try {
    const st = statSync(transcriptPath);
    if (st.size === 0) return empty;
    // Read full file for normal transcripts; tail-slice only if > 2 MB
    if (st.size <= 2 * 1024 * 1024) {
      raw = readFileSync(transcriptPath, 'utf8');
    } else {
      const buf = readFileSync(transcriptPath);
      raw = buf.subarray(Math.max(0, buf.length - 512 * 1024)).toString('utf8');
      const nl = raw.indexOf('\n');
      if (nl >= 0) raw = raw.slice(nl + 1);
    }
  } catch {
    return empty;
  }

  const lines = raw.split(/\r?\n/).filter(Boolean);
  const intents = [];
  const errors = [];
  const seenErr = new Set();

  for (let i = lines.length - 1; i >= 0; i--) {
    if (intents.length >= 3 && errors.length >= 5) break;
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      continue;
    }

    const source = String(entry.source || '').toUpperCase();
    const type = String(entry.type || '').toUpperCase();
    const status = String(entry.status || '').toUpperCase();
    const text = extractEntryText(entry).trim();

    if (
      intents.length < 3 &&
      (source === 'USER' || type === 'USER_INPUT') &&
      type !== 'SYSTEM_MESSAGE' &&
      text
    ) {
      const cleaned = extractCleanUserIntent(text);
      if (cleaned && !SYSTEM_NOISE_RE.test(cleaned)) {
        intents.push(truncateText(cleaned, 360));
      }
    }

    if (errors.length < 5) {
      const hasErr =
        status === 'ERROR' ||
        type === 'ERROR_MESSAGE' ||
        (Number.isFinite(Number(entry.exit_code)) && Number(entry.exit_code) > 0) ||
        Boolean(entry.error);
      if (hasErr) {
        const snippet = truncateText(entry.error || text || `exit_code=${entry.exit_code}`, 240);
        if (snippet && !seenErr.has(snippet)) {
          seenErr.add(snippet);
          errors.push(snippet);
        }
      }
    }
  }

  return {
    recentUserIntents: intents.reverse(),
    recentErrorsAndConstraints: errors.reverse(),
  };
}

function writeJsonAtomic(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

function serializedTokenCount(capsule) {
  return estimateTokens(JSON.stringify(capsule));
}

/**
 * Freeze compact pre-compaction state capsule within strict `maxTokens` budget (default 1,200).
 */
export function buildCapsule({
  conversationId = '',
  artifactDir = '',
  cwd = '',
  state = {},
  maxTokens = 1200,
  gitTimeoutMs = 2000,
} = {}) {
  const budget = Math.max(64, Math.floor(Number(maxTokens) || 1200));

  const pinnedFacts = Array.isArray(state?.pinnedFacts)
    ? state.pinnedFacts
        .map((x) => {
          const raw =
            typeof x === 'string'
              ? x
              : x && typeof x === 'object'
                ? x.fact || x.text || x.summary || ''
                : '';
          return truncateText(raw, 280);
        })
        .filter(Boolean)
        .slice(-10)
    : [];

  const workspaceTruth = collectWorkspaceTruth(cwd, gitTimeoutMs);
  const { recentUserIntents, recentErrorsAndConstraints } = scanTranscript(artifactDir);

  const capsule = {
    version: 1,
    conversationId: String(conversationId || ''),
    createdAt: new Date().toISOString(),
    cwd: String(cwd || ''),
    pinnedFacts,
    workspaceTruth,
    recentUserIntents,
    recentErrorsAndConstraints,
    estimatedTokens: 0,
  };

  // Iterative hard-trim: errors -> diffStat -> intents -> pinnedFacts oldest -> strings
  let guard = 0;
  while (serializedTokenCount({ ...capsule, estimatedTokens: 9999 }) > budget && guard < 200) {
    guard += 1;
    if (capsule.recentErrorsAndConstraints.length > 0) {
      capsule.recentErrorsAndConstraints.shift();
      continue;
    }
    if (capsule.workspaceTruth.diffStat.length > 0) {
      capsule.workspaceTruth.diffStat.pop();
      continue;
    }
    if (capsule.workspaceTruth.statusShort.length > 0) {
      capsule.workspaceTruth.statusShort.pop();
      continue;
    }
    if (capsule.recentUserIntents.length > 1) {
      capsule.recentUserIntents.shift();
      continue;
    }
    if (capsule.recentUserIntents.length === 1 && capsule.recentUserIntents[0].length > 60) {
      capsule.recentUserIntents[0] = truncateText(capsule.recentUserIntents[0], Math.floor(capsule.recentUserIntents[0].length / 2));
      continue;
    }
    if (capsule.recentUserIntents.length === 1) {
      capsule.recentUserIntents.pop();
      continue;
    }
    if (capsule.pinnedFacts.length > 1) {
      capsule.pinnedFacts.shift();
      continue;
    }
    if (capsule.pinnedFacts.length === 1 && capsule.pinnedFacts[0].length > 40) {
      capsule.pinnedFacts[0] = truncateText(capsule.pinnedFacts[0], Math.floor(capsule.pinnedFacts[0].length / 2));
      continue;
    }
    if (capsule.pinnedFacts.length === 1) {
      capsule.pinnedFacts.pop();
      continue;
    }
    if (capsule.cwd.length > 0) {
      capsule.cwd = '';
      continue;
    }
    break;
  }

  capsule.estimatedTokens = serializedTokenCount(capsule);
  if (capsule.estimatedTokens > budget) {
    capsule.estimatedTokens = serializedTokenCount(capsule);
  }

  if (artifactDir) {
    const outPath = join(artifactDir, 'scratch', 'compact_capsule.json');
    writeJsonAtomic(outPath, capsule);
  }

  return capsule;
}

/**
 * Format frozen state capsule into a concise hydration prompt for post-compaction or Tier-2 handoff.
 */
export function formatHydrateMessage(capsule) {
  if (!capsule || typeof capsule !== 'object') return '';
  const lines = [
    `# Context Capsule (${capsule.conversationId || 'unknown'})`,
    `Captured: ${capsule.createdAt || new Date().toISOString()}${capsule.cwd ? ` | CWD: ${capsule.cwd}` : ''}`,
  ];

  if (Array.isArray(capsule.pinnedFacts) && capsule.pinnedFacts.length > 0) {
    lines.push('', '## Pinned Facts');
    for (const fact of capsule.pinnedFacts) lines.push(`- ${fact}`);
  }

  const wt = capsule.workspaceTruth;
  if (wt && wt.isGitRepo && ((wt.statusShort?.length || 0) > 0 || (wt.diffStat?.length || 0) > 0)) {
    lines.push('', '## Workspace Truth (git)');
    if (wt.statusShort?.length) {
      lines.push('Status:');
      for (const s of wt.statusShort) lines.push(`  ${s}`);
    }
    if (wt.diffStat?.length) {
      lines.push('Diff Stat:');
      for (const d of wt.diffStat) lines.push(`  ${d}`);
    }
  }

  if (Array.isArray(capsule.recentUserIntents) && capsule.recentUserIntents.length > 0) {
    lines.push('', '## Recent User Intents');
    capsule.recentUserIntents.forEach((intent, i) => {
      lines.push(`${i + 1}. ${intent}`);
    });
  }

  if (Array.isArray(capsule.recentErrorsAndConstraints) && capsule.recentErrorsAndConstraints.length > 0) {
    lines.push('', '## Recent Errors & Constraints');
    for (const err of capsule.recentErrorsAndConstraints) lines.push(`- ${err}`);
  }

  return lines.join('\n');
}
