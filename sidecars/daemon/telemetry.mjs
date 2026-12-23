import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const CHANNEL_NAMES = Object.freeze([
  'systemPrompt',
  'userRules',
  'skills',
  'systemTools',
  'mcpTools',
  'userInput',
  'assistant',
  'toolResults',
  'subagent',
  'checkpoint',
]);

const PROTO_TOKEN_TYPES = Object.freeze({
  1: 'TOKEN_TYPE_SYSTEM_PROMPT',
  2: 'TOKEN_TYPE_TOOLS',
  3: 'TOKEN_TYPE_RULES',
  4: 'TOKEN_TYPE_MCP_TOOLS',
  5: 'TOKEN_TYPE_SKILLS',
  6: 'TOKEN_TYPE_SUBAGENTS',
  7: 'TOKEN_TYPE_CHAT_MESSAGES',
  8: 'TOKEN_TYPE_WORKFLOWS',
  9: 'TOKEN_TYPE_PLUGINS',
  10: 'TOKEN_TYPE_FLOWS',
});

const PROTO_TOKEN_SOURCES = Object.freeze({
  1: 'TOKEN_SOURCE_SYSTEM',
  2: 'TOKEN_SOURCE_USER',
});

const sqliteTelemetryCache = new Map();
const sleepSab = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(sleepSab, 0, 0, ms);
}

export function createEmptyChannels() {
  const out = {};
  for (const name of CHANNEL_NAMES) out[name] = 0;
  return out;
}

/**
 * Compute static floor, dynamic payload, and compressibility ratio from the 10 channels.
 */
export function computeChannelMetrics(channels = {}, maxContextTokens = 0, promptTokens = 0) {
  const normalized = createEmptyChannels();
  for (const name of CHANNEL_NAMES) {
    const v = Number(channels?.[name]);
    normalized[name] = Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
  }

  const staticFloor =
    normalized.systemPrompt +
    normalized.userRules +
    normalized.skills +
    normalized.systemTools +
    normalized.mcpTools;

  const dynamicPayload =
    normalized.userInput +
    normalized.assistant +
    normalized.toolResults +
    normalized.subagent +
    normalized.checkpoint;

  const compressibleTokens =
    normalized.userInput +
    normalized.assistant +
    normalized.toolResults +
    normalized.subagent;

  const maxTok = Number.isFinite(Number(maxContextTokens)) && Number(maxContextTokens) > 0
    ? Number(maxContextTokens)
    : 0;
  const promptTok = Number.isFinite(Number(promptTokens)) && Number(promptTokens) > 0
    ? Number(promptTokens)
    : 0;
  const channelTotal = staticFloor + dynamicPayload;
  const effectiveTotal = Math.max(promptTok, channelTotal);
  const compressibleRatio = effectiveTotal > 0 ? Math.min(1, compressibleTokens / effectiveTotal) : 0;
  const compressibleRatioOfWindow = maxTok > 0 ? Math.min(1, compressibleTokens / maxTok) : 0;

  return {
    channels: normalized,
    staticFloor,
    dynamicPayload,
    compressibleTokens,
    compressibleRatio,
    compressibleRatioOfWindow,
  };
}

function toBytes(raw) {
  if (!raw) return null;
  if (raw instanceof Uint8Array) return raw;
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return null;
}

function readVarint(buf, state, limit) {
  let result = 0n;
  let shift = 0n;
  while (state.off < limit) {
    const b = buf[state.off++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return BigInt.asUintN(64, result);
    shift += 7n;
    if (shift >= 70n) break;
  }
  return BigInt.asUintN(64, result);
}

function readWireFields(buf, start = 0, end = buf.length) {
  const fields = new Map();
  const state = { off: start };
  while (state.off < end) {
    const tag = Number(BigInt.asUintN(32, readVarint(buf, state, end)));
    const fieldNumber = tag >>> 3;
    const wireType = tag & 7;
    if (fieldNumber === 0) break;

    let value;
    if (wireType === 0) {
      value = readVarint(buf, state, end);
    } else if (wireType === 1) {
      const next = Math.min(end, state.off + 8);
      value = buf.subarray(state.off, next);
      state.off = next;
    } else if (wireType === 2) {
      const len = Number(BigInt.asUintN(32, readVarint(buf, state, end)));
      const next = Math.min(end, state.off + Math.max(0, len));
      value = buf.subarray(state.off, next);
      state.off = next;
    } else if (wireType === 5) {
      const next = Math.min(end, state.off + 4);
      value = buf.subarray(state.off, next);
      state.off = next;
    } else if (wireType === 3) {
      // Skip legacy group until matching end-group (wireType 4)
      let depth = 1;
      while (state.off < end && depth > 0) {
        const innerTag = Number(BigInt.asUintN(32, readVarint(buf, state, end)));
        const innerWt = innerTag & 7;
        if (innerWt === 3) depth += 1;
        else if (innerWt === 4) depth -= 1;
        else if (innerWt === 0) readVarint(buf, state, end);
        else if (innerWt === 1) state.off = Math.min(end, state.off + 8);
        else if (innerWt === 2) {
          const l = Number(BigInt.asUintN(32, readVarint(buf, state, end)));
          state.off = Math.min(end, state.off + Math.max(0, l));
        } else if (innerWt === 5) state.off = Math.min(end, state.off + 4);
        else state.off = end;
      }
      continue;
    } else {
      break;
    }

    if (!fields.has(fieldNumber)) fields.set(fieldNumber, []);
    fields.get(fieldNumber).push({ wireType, value });
  }
  return fields;
}

function utf8(bytes) {
  return bytes instanceof Uint8Array ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8') : '';
}

function firstVarint(fields, fieldNumber) {
  const entries = fields.get(fieldNumber);
  if (!entries) return null;
  for (const item of entries) {
    if (item.wireType === 0) return Number(BigInt.asIntN(32, item.value));
  }
  return null;
}

function firstBytes(fields, fieldNumber) {
  const entries = fields.get(fieldNumber);
  if (!entries) return null;
  for (const item of entries) {
    if (item.wireType === 2) return item.value;
  }
  return null;
}

function parseTokenGroup(bytes, depth = 0) {
  const fields = readWireFields(bytes);
  const nameBytes = firstBytes(fields, 1);
  const name = nameBytes ? utf8(nameBytes) : '';
  const typeNum = firstVarint(fields, 2) || 0;
  const f3Num = firstVarint(fields, 3);
  const f4Num = firstVarint(fields, 4);

  const sourceNum = depth === 0 ? (f3Num || 0) : 0;
  const tokens =
    f4Num !== null
      ? Math.max(0, f4Num)
      : depth > 0 && f3Num !== null
        ? Math.max(0, f3Num)
        : 0;

  const children = [];
  if (depth < 3) {
    for (const fn of [5, 2]) {
      for (const entry of fields.get(fn) || []) {
        if (entry.wireType === 2) {
          children.push(parseTokenGroup(entry.value, depth + 1));
        }
      }
    }
  }

  return {
    name,
    type: typeNum,
    typeName: PROTO_TOKEN_TYPES[typeNum] || '',
    source: sourceNum,
    sourceName: PROTO_TOKEN_SOURCES[sourceNum] || '',
    tokens,
    children,
  };
}

function classifyPromptBucket(name, typeName = '') {
  const key = String(name || typeName || '')
    .trim()
    .toLowerCase()
    .replace(/^token_type_/, '')
    .replace(/[\s-]+/g, '_');
  if (key === 'skills' || key === 'skill') return 'skills';
  if (key === 'user_rules' || key === 'user_rule' || key === 'rules' || key === 'rule') return 'userRules';
  if (key === 'mcp_servers' || key === 'mcp_tools' || key === 'mcp' || key.startsWith('mcp_')) return 'mcpTools';
  return 'systemPrompt';
}

function isMcpItem(name, sourceName = '', typeName = '') {
  const n = String(name || '').trim().toLowerCase();
  const s = String(sourceName || '').toUpperCase();
  const t = String(typeName || '').toUpperCase();
  return (
    s.includes('MCP') ||
    t.includes('MCP') ||
    n.startsWith('mcp_') ||
    n.startsWith('mcp-') ||
    n === 'call_mcp_tool' ||
    n === 'list_mcp_resources' ||
    n === 'read_mcp_resource'
  );
}

function classifyChatChild(child) {
  const raw = String(child?.name || child?.typeName || '').trim().toUpperCase().replace(/^\d+:\s*/, '');
  if (raw.includes('CHECKPOINT') || raw.includes('SUMMARY')) return 'checkpoint';
  if (raw.includes('PLANNER_RESPONSE') || raw.includes('ASSISTANT') || raw.includes('MODEL')) return 'assistant';
  if (raw.includes('SYSTEM_MESSAGE') || raw.includes('SUBAGENT')) return 'subagent';
  if (raw.includes('USER_INPUT') || raw === 'USER') return 'userInput';
  return 'toolResults';
}

function classifyGroupFallback(group) {
  const key = String(group?.name || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (key.includes('checkpoint') || key.includes('context_summary') || key === 'summary') return 'checkpoint';
  if (key.includes('user_input') || key === 'user') return 'userInput';
  if (key.includes('assistant') || key.includes('planner') || key === 'model') return 'assistant';
  if (key.includes('subagent') || key.includes('system_message')) return 'subagent';
  if (key.includes('tool_result') || key.includes('toolresults')) return 'toolResults';
  if (key.includes('mcp')) return 'mcpTools';
  if (key.includes('skill')) return 'skills';
  if (key.includes('rule')) return 'userRules';
  if (key.includes('tool')) return 'systemTools';
  if (key.includes('chat') || key.includes('message')) return 'chatMessages';
  return 'systemPrompt';
}

function mapGroupsToChannels(groups) {
  const channels = createEmptyChannels();
  for (const g of groups) {
    const t = g.type;
    const tok = Math.max(0, Number(g.tokens) || 0);
    const children = Array.isArray(g.children) ? g.children : [];
    const fallbackKind = classifyGroupFallback(g);

    if (t === 1 || (t === 0 && fallbackKind === 'systemPrompt' && /system.?prompt/i.test(g.name))) {
      if (children.length > 0) {
        let sum = 0;
        for (const c of children) {
          const ct = Math.max(0, Number(c.tokens) || 0);
          sum += ct;
          channels[classifyPromptBucket(c.name, c.typeName)] += ct;
        }
        if (tok > sum) channels.systemPrompt += tok - sum;
      } else {
        channels.systemPrompt += tok;
      }
    } else if (t === 2 || (t === 0 && fallbackKind === 'systemTools')) {
      if (children.length > 0) {
        let sum = 0;
        for (const c of children) {
          const ct = Math.max(0, Number(c.tokens) || 0);
          sum += ct;
          const bucket = isMcpItem(c.name, c.sourceName || g.sourceName, c.typeName || g.typeName)
            ? 'mcpTools'
            : 'systemTools';
          channels[bucket] += ct;
        }
        if (tok > sum) {
          const remBucket = isMcpItem(g.name, g.sourceName, g.typeName) ? 'mcpTools' : 'systemTools';
          channels[remBucket] += tok - sum;
        }
      } else {
        const bucket = isMcpItem(g.name, g.sourceName, g.typeName) ? 'mcpTools' : 'systemTools';
        channels[bucket] += tok;
      }
    } else if (t === 3) {
      channels.userRules += tok;
    } else if (t === 4) {
      channels.mcpTools += tok;
    } else if (t === 5) {
      channels.skills += tok;
    } else if (t === 6) {
      if (g.source === 1) {
        channels.systemPrompt += tok;
      } else {
        channels.subagent += tok;
      }
    } else if (t === 7 || (t === 0 && fallbackKind === 'chatMessages')) {
      if (children.length > 0) {
        let sum = 0;
        for (const c of children) {
          const ct = Math.max(0, Number(c.tokens) || 0);
          sum += ct;
          channels[classifyChatChild(c)] += ct;
        }
        if (tok > sum) channels.userInput += tok - sum;
      } else {
        channels.userInput += tok;
      }
    } else if (t === 8 || t === 9 || t === 10) {
      if (t === 8 && /skill/i.test(g.name)) {
        channels.skills += tok;
      } else {
        channels.systemPrompt += tok;
      }
    } else {
      channels[fallbackKind === 'chatMessages' ? 'userInput' : fallbackKind] += tok;
    }
  }
  return channels;
}

/**
 * Zero-dependency protobuf wire reader for `gen_metadata.data` (`f1.f9.f10`) or direct `CtxWin` (`f10`) payloads.
 */
export function decodeProtobufFields(buf) {
  const bytes = toBytes(buf);
  if (!bytes || bytes.length === 0) {
    return { used: 0, max: 0, groups: [], channels: createEmptyChannels(), hasBreakdown: false, fields: {} };
  }

  const rootFields = readWireFields(bytes);
  let ctxFields = null;

  // Check `f1.f9.f10` (gen_metadata.data -> chatModel -> chatStartMetadata -> contextWindowMetadata)
  const f1Bytes = firstBytes(rootFields, 1);
  if (f1Bytes) {
    const f1Fields = readWireFields(f1Bytes);
    const f9Bytes = firstBytes(f1Fields, 9);
    if (f9Bytes) {
      const f9Fields = readWireFields(f9Bytes);
      const f10Bytes = firstBytes(f9Fields, 10);
      if (f10Bytes) {
        ctxFields = readWireFields(f10Bytes);
      }
    }
  }

  // Fallback: direct CtxWin slice where f1 is varint (used) or f4 is varint (max)
  if (!ctxFields && (firstVarint(rootFields, 1) !== null || firstVarint(rootFields, 4) !== null || firstBytes(rootFields, 3))) {
    ctxFields = rootFields;
  }

  let used = 0;
  let max = 0;
  const groups = [];
  let totalTokens = 0;

  if (ctxFields) {
    used = Math.max(0, firstVarint(ctxFields, 1) || 0);
    max = Math.max(0, firstVarint(ctxFields, 4) || 0);
    const tbBytes = firstBytes(ctxFields, 3);
    if (tbBytes) {
      const tbFields = readWireFields(tbBytes);
      for (const entry of tbFields.get(1) || []) {
        if (entry.wireType === 2) {
          groups.push(parseTokenGroup(entry.value, 0));
        }
      }
      totalTokens = Math.max(0, firstVarint(tbFields, 2) || 0);
    }
  }

  const channels = mapGroupsToChannels(groups);
  const plainFields = {};
  for (const [k, v] of rootFields.entries()) plainFields[k] = v;

  return {
    used: used || totalTokens,
    max,
    groups,
    channels,
    hasBreakdown: groups.length > 0,
    fields: plainFields,
  };
}

function resolveDefaultDbPath(cascadeId, agyDir) {
  const base = agyDir || join(homedir(), '.gemini', 'antigravity');
  const primary = join(base, 'conversations', `${cascadeId}.db`);
  if (existsSync(primary) || agyDir) return primary;
  const cliFallback = join(homedir(), '.gemini', 'antigravity-cli', 'conversations', `${cascadeId}.db`);
  return existsSync(cliFallback) ? cliFallback : primary;
}

function isSqliteBusyError(err) {
  const msg = String(err?.message || err?.code || '').toUpperCase();
  return msg.includes('SQLITE_BUSY') || msg.includes('SQLITE_LOCKED') || msg.includes('DATABASE IS LOCKED');
}

/**
 * Read step & gen_metadata telemetry from `<cascadeId>.db` using `node:sqlite` in read-only mode.
 */
export function readSqliteTelemetry(cascadeId, { agyDir, dbPath, maxRetries = 3 } = {}) {
  const file = dbPath || (cascadeId ? resolveDefaultDbPath(cascadeId, agyDir) : '');
  if (!file || !existsSync(file)) return null;

  let dbStat;
  let walStat = null;
  try {
    dbStat = statSync(file);
    const walFile = `${file}-wal`;
    if (existsSync(walFile)) walStat = statSync(walFile);
  } catch {
    return null;
  }

  const cacheKey = `${file}`;
  const sig = `${dbStat.mtimeMs}:${dbStat.size}:${walStat ? `${walStat.mtimeMs}:${walStat.size}` : '0:0'}`;
  const cached = sqliteTelemetryCache.get(cacheKey);
  if (cached && cached.sig === sig) {
    return cached.value;
  }

  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let db = null;
    try {
      db = new DatabaseSync(file, { readOnly: true });

      let checkpointCount = 0;
      let lastCheckpointStep = -1;
      let stepCount = 0;

      try {
        const cpRow = db
          .prepare('SELECT COUNT(*) AS checkpointCount, MAX(idx) AS lastCheckpointStep FROM steps WHERE step_type = 23')
          .get();
        checkpointCount = Number(cpRow?.checkpointCount) || 0;
        lastCheckpointStep = cpRow?.lastCheckpointStep !== null && cpRow?.lastCheckpointStep !== undefined
          ? Number(cpRow.lastCheckpointStep)
          : -1;
      } catch {
        // Table `steps` may be absent in minimal fixtures
      }

      try {
        const maxRow = db.prepare('SELECT MAX(idx) AS maxIdx FROM steps').get();
        stepCount = maxRow?.maxIdx !== null && maxRow?.maxIdx !== undefined ? Number(maxRow.maxIdx) : 0;
      } catch {
        // Ignore missing steps table
      }

      let used = 0;
      let max = 0;
      let channels = createEmptyChannels();
      let hasBreakdown = false;

      try {
        // Latest row first; scan up to 8 recent rows if latest omitted tokenBreakdown
        const latestRow = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get();
        if (latestRow?.data) {
          const decoded = decodeProtobufFields(latestRow.data);
          used = decoded.used;
          max = decoded.max;
          channels = decoded.channels;
          hasBreakdown = decoded.hasBreakdown;
        }
        if (!hasBreakdown || !used || !max) {
          const recentRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 8').all();
          for (const row of recentRows) {
            if (!row?.data) continue;
            const decoded = decodeProtobufFields(row.data);
            if (!used && decoded.used) used = decoded.used;
            if (!max && decoded.max) max = decoded.max;
            if (!hasBreakdown && decoded.hasBreakdown) {
              channels = decoded.channels;
              hasBreakdown = true;
            }
            if (used && max && hasBreakdown) break;
          }
        }
      } catch {
        // Table `gen_metadata` may be absent
      }

      const metrics = computeChannelMetrics(channels, max, used);
      const value = {
        cascadeId: cascadeId || '',
        dbPath: file,
        used,
        max,
        usedPct: max > 0 ? Number(((used / max) * 100).toFixed(2)) : 0,
        channels: metrics.channels,
        staticFloor: metrics.staticFloor,
        dynamicPayload: metrics.dynamicPayload,
        compressibleTokens: metrics.compressibleTokens,
        compressibleRatio: hasBreakdown && max > 0 ? metrics.compressibleRatio : null,
        hasBreakdown,
        checkpointCount,
        lastCheckpointStep,
        checkpointSig: `${checkpointCount}:${lastCheckpointStep}`,
        stepCount,
        mtimeMs: walStat ? Math.max(dbStat.mtimeMs, walStat.mtimeMs) : dbStat.mtimeMs,
      };

      sqliteTelemetryCache.set(cacheKey, { sig, value });
      return value;
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries && isSqliteBusyError(err)) {
        sleepSync(25 * 2 ** attempt);
        continue;
      }
      break;
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  if (lastErr && isSqliteBusyError(lastErr)) {
    return cached?.value || null;
  }
  return null;
}

function estimateRoughTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code >= 0x3000 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af) || (code >= 0xf900 && code <= 0xfaff)) {
      cjk += 1;
    }
  }
  return Math.ceil(cjk / 1.5 + (text.length - cjk) / 4);
}

function scanTranscriptFallback(artifactDir) {
  if (!artifactDir) return null;
  const transcriptPath = join(artifactDir, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(transcriptPath)) return null;

  let raw = '';
  try {
    raw = readFileSync(transcriptPath, 'utf8');
  } catch {
    return null;
  }
  if (!raw.trim()) return null;

  const lines = raw.split(/\r?\n/).filter(Boolean);
  const channels = createEmptyChannels();
  let checkpointCount = 0;
  let lastCheckpointStep = -1;
  let stepCount = 0;
  let latestPromptTokens = 0;
  let isRunning = false;

  for (let i = 0; i < lines.length; i++) {
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    const idx = Number.isFinite(Number(entry.step_index)) ? Number(entry.step_index) : i;
    if (idx > stepCount) stepCount = idx;
    isRunning = entry.status === 'RUNNING' || entry.status === 'PENDING';

    const type = String(entry.type || '').toUpperCase();
    const source = String(entry.source || '').toUpperCase();
    const content = typeof entry.content === 'string' ? entry.content : JSON.stringify(entry.content || '');
    const tok = estimateRoughTokens(content);

    if (type.includes('CHECKPOINT') || content.startsWith('<CONTEXT_SUMMARY>')) {
      checkpointCount += 1;
      lastCheckpointStep = idx;
      channels.checkpoint += tok;
    } else if (source === 'USER' || type === 'USER_INPUT') {
      channels.userInput += tok;
    } else if (type === 'PLANNER_RESPONSE' || source === 'MODEL') {
      channels.assistant += tok + (Number(entry.output_tokens) || 0);
      const inTok = Number(entry.input_tokens) || 0;
      const cacheTok = Number(entry.cache_read_tokens) || 0;
      if (inTok + cacheTok > 0) latestPromptTokens = inTok + cacheTok;
    } else if (type === 'SYSTEM_MESSAGE' || source === 'SYSTEM' || source === 'SYSTEM_SDK') {
      channels.subagent += tok;
    } else {
      channels.toolResults += tok;
    }
  }

  const maxContextTokens = 200000;
  const promptTokens = latestPromptTokens || (channels.userInput + channels.assistant + channels.toolResults + channels.subagent + channels.checkpoint);
  const metrics = computeChannelMetrics(channels, maxContextTokens, promptTokens);

  return {
    usedPct: maxContextTokens > 0 ? Number(((promptTokens / maxContextTokens) * 100).toFixed(2)) : 0,
    promptTokens,
    maxContextTokens,
    channels: metrics.channels,
    staticFloor: metrics.staticFloor,
    dynamicPayload: metrics.dynamicPayload,
    compressibleTokens: metrics.compressibleTokens,
    compressibleRatio: maxContextTokens > 0 ? metrics.compressibleRatio : null,
    checkpointCount,
    lastCheckpointStep,
    checkpointSig: `${checkpointCount}:${lastCheckpointStep}`,
    isRunning,
    stepCount,
  };
}

/**
 * Dual-source watermark sensing: fast CLI status snapshot (<=15s) + SQLite/transcript enrichment & fallback.
 */
export function collectTelemetry({
  conversationId,
  artifactDir = '',
  snapshotPath,
  dbPath,
  agyDir,
  nowMs = Date.now(),
} = {}) {
  const defaultSnapshot = join(
    homedir(),
    '.gemini',
    'antigravity',
    'sidecar_data',
    'agy-monitor',
    'panel',
    'data',
    'cli-status-snapshot.json'
  );
  const snapFile = snapshotPath || defaultSnapshot;

  let snap = null;
  if (snapFile && existsSync(snapFile)) {
    try {
      const parsed = JSON.parse(readFileSync(snapFile, 'utf8'));
      const active = parsed?.activeConversation;
      const updatedAtMs = Number(parsed?.updatedAtMs);
      if (
        active &&
        conversationId &&
        active.cascadeId === conversationId &&
        Number.isFinite(updatedAtMs) &&
        nowMs - updatedAtMs <= 15000 &&
        nowMs - updatedAtMs >= -60000
      ) {
        snap = {
          usedPct: Number(active.usedPct) || 0,
          promptTokens: Number(active.latestPromptTokens) || 0,
          isRunning: Boolean(active.isRunning),
          stepCount: Number(active.stepCount) || 0,
          updatedAtMs,
        };
      }
    } catch {
      // Ignore malformed/transient snapshot
    }
  }

  const sqliteData = conversationId ? readSqliteTelemetry(conversationId, { agyDir, dbPath }) : null;
  const transcriptData = (!snap && (!sqliteData || (!sqliteData.used && !sqliteData.hasBreakdown)))
    ? scanTranscriptFallback(artifactDir)
    : null;

  let source = 'none';
  if (snap && sqliteData) source = 'snapshot+sqlite';
  else if (snap) source = 'snapshot';
  else if (sqliteData) source = 'sqlite';
  else if (transcriptData) source = 'transcript';

  const promptTokens = snap ? snap.promptTokens : (sqliteData?.used ?? transcriptData?.promptTokens ?? 0);
  let maxContextTokens = sqliteData?.max || 0;
  if (!maxContextTokens && snap && snap.usedPct > 0 && snap.promptTokens > 0) {
    maxContextTokens = Math.round(snap.promptTokens / (snap.usedPct / 100));
  }
  if (!maxContextTokens && transcriptData) {
    maxContextTokens = transcriptData.maxContextTokens;
  }

  const usedPct = snap
    ? snap.usedPct
    : (sqliteData?.usedPct ?? transcriptData?.usedPct ?? 0);

  const rawChannels = sqliteData?.hasBreakdown
    ? sqliteData.channels
    : (transcriptData?.channels || createEmptyChannels());
  const metrics = computeChannelMetrics(rawChannels, maxContextTokens, promptTokens);
  const hasBreakdown = Boolean(sqliteData?.hasBreakdown || transcriptData);

  const checkpointCount = sqliteData?.checkpointCount ?? transcriptData?.checkpointCount ?? 0;
  const lastCheckpointStep = sqliteData?.lastCheckpointStep ?? transcriptData?.lastCheckpointStep ?? -1;

  return {
    source,
    conversationId: conversationId || '',
    usedPct,
    promptTokens,
    maxContextTokens,
    channels: metrics.channels,
    staticFloor: metrics.staticFloor,
    dynamicPayload: metrics.dynamicPayload,
    compressibleTokens: metrics.compressibleTokens,
    compressibleRatio: hasBreakdown && maxContextTokens > 0 ? metrics.compressibleRatio : null,
    checkpointCount,
    lastCheckpointStep,
    checkpointSig: `${checkpointCount}:${lastCheckpointStep}`,
    isRunning: snap ? snap.isRunning : (transcriptData?.isRunning ?? false),
    stepCount: snap ? Math.max(snap.stepCount, sqliteData?.stepCount || 0) : (sqliteData?.stepCount ?? transcriptData?.stepCount ?? 0),
    updatedAtMs: snap ? snap.updatedAtMs : (sqliteData?.mtimeMs || nowMs),
  };
}
