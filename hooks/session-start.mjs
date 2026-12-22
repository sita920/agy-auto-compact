import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  getAgyDir,
  getPluginDataDir,
  getStatePath,
  isMainModule,
  isSubagentTranscript,
  readConvState,
  readStdin,
  writeConvStateAtomic,
  writeJsonOut,
} from './common.mjs';

const HANDOFF_RE = /auto-compacted|\[AUTO-COMPACT HANDOFF\]/i;
const UUID_FROM_RE = /(?:handoffFrom|fromConversationId|from|source)[:=\s]+([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i;

function readTranscriptHead(artifactDir, maxBytes = 32768) {
  if (!artifactDir || typeof artifactDir !== 'string') return '';
  const transcriptPath = join(artifactDir, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(transcriptPath)) return '';
  let fd = -1;
  try {
    fd = openSync(transcriptPath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return bytesRead > 0 ? buf.subarray(0, bytesRead).toString('utf-8') : '';
  } catch {
    return '';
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

function claimPendingHandoff(pluginDataDir, conversationId, cwd) {
  const dataDir = getPluginDataDir(pluginDataDir);
  const candidates = [
    join(dataDir, 'pending-handoffs.json'),
    join(dataDir, 'daemon', 'data', 'pending-handoffs.json'),
  ];
  if (!pluginDataDir) {
    candidates.push(
      join(getAgyDir(), 'sidecar_data', 'agy-auto-compact', 'daemon', 'data', 'pending-handoffs.json')
    );
  }
  const pendingPath = candidates.find((p) => existsSync(p));
  if (!pendingPath) return null;

  let raw;
  try {
    raw = JSON.parse(readFileSync(pendingPath, 'utf-8'));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;

  const normCid = String(conversationId || '').trim().toLowerCase();
  const normCwd = String(cwd || '').trim().toLowerCase();
  let matched = null;
  let updated = false;

  const matchRecord = (rec) => {
    if (!rec || typeof rec !== 'object' || rec.consumed) return false;
    const targetCid = String(rec.toConversationId || rec.targetConversationId || rec.conversationId || '').trim().toLowerCase();
    if (normCid && targetCid && targetCid === normCid) return true;
    const recCwd = String(rec.cwd || '').trim().toLowerCase();
    if (!targetCid && normCwd && recCwd && recCwd === normCwd) return true;
    return false;
  };

  if (Array.isArray(raw)) {
    for (const rec of raw) {
      if (matchRecord(rec)) {
        matched = { ...rec };
        rec.consumed = true;
        rec.boundConversationId = conversationId;
        rec.consumedAt = Date.now();
        updated = true;
        break;
      }
    }
  } else if (Array.isArray(raw.pending)) {
    for (const rec of raw.pending) {
      if (matchRecord(rec)) {
        matched = { ...rec };
        rec.consumed = true;
        rec.boundConversationId = conversationId;
        rec.consumedAt = Date.now();
        updated = true;
        break;
      }
    }
  } else if (normCid) {
    const directKey = Object.keys(raw).find((k) => k.toLowerCase() === normCid);
    if (directKey && raw[directKey] && typeof raw[directKey] === 'object' && !raw[directKey].consumed) {
      matched = { ...raw[directKey] };
      raw[directKey].consumed = true;
      raw[directKey].consumedAt = Date.now();
      updated = true;
    }
  }

  if (updated) {
    try {
      mkdirSync(dirname(pendingPath), { recursive: true });
      const tmp = `${pendingPath}.tmp.${process.pid}.${Date.now()}`;
      writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', 'utf-8');
      renameSync(tmp, pendingPath);
    } catch {
      // non-fatal
    }
  }

  return matched;
}

export function evaluateSessionStart(input, deps = {}) {
  const artifactDir = typeof input?.artifactDirectoryPath === 'string'
    ? input.artifactDirectoryPath
    : (typeof input?.artifactDir === 'string' ? input.artifactDir : '');

  if (isSubagentTranscript(artifactDir)) {
    return {};
  }

  const conversationId = String(input?.conversationId || input?.cascadeId || '').trim();
  if (!conversationId && !artifactDir) {
    return {};
  }

  const statePath = getStatePath(artifactDir, conversationId);
  const stateExists = existsSync(statePath);
  const state = readConvState(artifactDir, conversationId);
  let dirty = !stateExists;

  const pluginDataDir = deps.pluginDataDir;
  const cwd = typeof input?.cwd === 'string' ? input.cwd : (typeof input?.workspacePath === 'string' ? input.workspacePath : '');

  // Check pending handoff registry first
  if (!state.handoffBound) {
    const pending = claimPendingHandoff(pluginDataDir, conversationId, cwd);
    if (pending) {
      state.handoffBound = true;
      state.handoffFrom =
        pending.handoffFrom ||
        pending.fromConversationId ||
        pending.sourceConversationId ||
        pending.from ||
        null;
      dirty = true;
    }
  }

  // Check input prompt / metadata / transcript head for handoff continuation markers
  if (!state.handoffBound) {
    const promptParts = [
      input?.prompt,
      input?.initialPrompt,
      input?.userInput,
      input?.message,
      input?.metadata?.handoffFrom,
      input?.handoffFrom,
    ]
      .filter((v) => typeof v === 'string' && v.length > 0)
      .join('\n');

    const transcriptHead = promptParts && HANDOFF_RE.test(promptParts)
      ? ''
      : readTranscriptHead(artifactDir);
    const combined = `${promptParts}\n${transcriptHead}`;

    const explicitFlag = Boolean(
      input?.handoffFrom ||
      input?.metadata?.handoffFrom ||
      input?.metadata?.autoCompacted ||
      HANDOFF_RE.test(combined)
    );

    if (explicitFlag) {
      const fromMatch = combined.match(UUID_FROM_RE);
      state.handoffBound = true;
      state.handoffFrom =
        input?.handoffFrom ||
        input?.metadata?.handoffFrom ||
        (fromMatch ? fromMatch[1] : state.handoffFrom) ||
        'auto-compacted';
      dirty = true;
    }
  }

  if (dirty) {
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
  const res = evaluateSessionStart(input);
  writeJsonOut(res);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main().catch(() => {
    writeJsonOut({});
  });
}
