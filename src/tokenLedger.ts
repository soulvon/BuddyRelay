import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PATHS, resolveHostDataDirs } from './constants';
import { atomicWriteJsonSync, normalizeCacheKey, readJsonFileSafe, withFileLockSync } from './atomicFile';

/**
 * 本地 Token 消耗账本引擎（零 vscode 依赖）
 * - 只读扫描 CodeBuddy IDE 扩展日志与 CodeBuddy CLI / WorkBuddy JSONL 会话文件
 * - 真正字节偏移增量读取（headSig 校验防轮转 + IDE 状态机续跑），活跃日志增量扫 < 1ms
 * - 冷扫采用 indexOf('\n') 零数组分配切片 + 字符串前置快筛，严格扣除 cacheRead
 */

export type TokenSource = 'ide' | 'cli' | 'workbuddy';
export interface TokenModelRates { input: number; cacheRead: number; output: number; cacheWrite?: number; }
export interface TokenPeriodBucket {
  input: number; cacheRead: number; cacheWrite: number; output: number; thinking: number;
  weighted: number; total: number; calls: number; cacheHitPct: number; costUsd: number; savedByCacheUsd: number; credits: number;
}
export interface AccountTokenSummary {
  uid: string; todayTokens: number; todayWeighted: number; todayCostUsd: number; todayCalls: number; todayCacheHitPct: number;
  totalTokens: number; totalWeighted: number; totalCostUsd: number; totalCalls: number;
}
export interface TokenModelStat {
  model: string; displayName: string; input: number; cacheRead: number; cacheWrite: number; output: number; thinking: number;
  weighted: number; total: number; calls: number; sharePct: number; cacheHitPct: number; costUsd: number; savedByCacheUsd: number;
}
export interface TokenDailyPoint {
  date: string; total: number; weighted: number; costUsd: number; calls: number; input: number; cacheRead: number; output: number;
}
export interface TokenSlice {
  date: string; uid: string; source: TokenSource; model: string; displayName: string;
  input: number; cacheRead: number; cacheWrite: number; output: number; thinking: number;
  total: number; weighted: number; calls: number; costUsd: number; savedByCacheUsd: number;
}
export interface TokenLedgerSummary {
  scannedAt: number; scanElapsedMs: number; todayKey: string; totalCalls: number; cacheHealthy: boolean;
  totals: { today: TokenPeriodBucket; last7d: TokenPeriodBucket; last30d: TokenPeriodBucket; allTime: TokenPeriodBucket };
  perAccount: Record<string, AccountTokenSummary>;
  bySource: Record<TokenSource, { total: number; weighted: number; calls: number; costUsd: number }>;
  models: TokenModelStat[]; daily30: TokenDailyPoint[]; slices: TokenSlice[];
}
export interface TokenLedgerOptions {
  hostLogDirs?: string[]; cliProjectsDir?: string; workbuddyDirs?: string[];
  cacheFilePath?: string; nowProvider?: () => number; ttlMs?: number;
}

interface ParsedTokenEvent {
  date: string; uid: string; source: TokenSource; model: string; displayName: string;
  input: number; cacheRead: number; cacheWrite: number; output: number; thinking: number;
  total: number; credits: number; dedupKey: string;
  tsMs?: number; sessionId?: string;
}
interface UidTimelinePoint { tsMs: number; uid: string; }
interface V51AttributionIndex {
  ideSessionIds: Set<string>;
  sessionTimelines: Map<string, UidTimelinePoint[]>;
  globalTimeline: UidTimelinePoint[];
}
interface IdeParseState {
  firstUid: string;
  currentUid: string;
  lastModel: { id: string; name: string };
  agentModels: Record<string, { id: string; name: string }>;
  agentRequestIds: Record<string, string>;
}
interface CachedFileEntry {
  size: number;
  mtimeMs: number;
  source: TokenSource;
  events: ParsedTokenEvent[];
  offset?: number;
  headSig?: string;
  lineCount?: number;
  ideState?: IdeParseState;
}
interface PersistedLedgerCache { version: number; updatedAt: number; files: Record<string, CachedFileEntry>; }

const CACHE_VERSION = 2;
const DEFAULT_TTL_MS = 25_000;
const HEAD_SIG_BYTES = 128;
const SESSION_DIR_RE = /^\d{8}T\d{6}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UID_PATTERNS = [
  /identity=\{"uid":"([0-9a-f-]{36})"/,
  /currentUid:\s*([0-9a-f-]{36})/,
  /\[AgentHarnessHost\] account\/provision state=authenticated uid=([0-9a-f-]{36})/,
  /Session restored from secret storage\.\s*uid:\s*([0-9a-f-]{36})/
];
const V51_LOG_TS_RE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}\.\d+)/;
const V51_UID_LINE_RE = /(?:account\/provision state=authenticated uid=|\[BYOK-SWITCH\] (?:switched to|migrated \d+ catalog sessions to) uid=|Session restored from secret storage\.\s*uid:\s*)([0-9a-f-]{36})/;
const V51_SESSION_ID_RE = /\b(?:session|conversation)=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const V51_WORKER_FAST_RE = /account\/provision state=authenticated uid=|\[BYOK-SWITCH\] (?:switched to|migrated \d+ catalog sessions to) uid=|Session restored from secret storage\.|\bsession=[0-9a-f]{8}-|\bconversation=[0-9a-f]{8}-/gi;
const ATTRIBUTION_MAX_GAP_MS = 72 * 3600_000;
const MODEL_PREPARED_RE = /\[CraftInvokableAgent\]\s*\[([0-9a-f]+)\]\s*Model prepared:\s*(.+?)\s*\(([^)]+)\)/;
const MODEL_INIT_RE = /ModelProvider initialized,\s*modelId:\s*([^\s,]+)(?:,\s*modelName:\s*([^,\r\n]+))?/;
const MODEL_MAX_TOKENS_RE = /max_tokens resolved:.*?\bmodelId=([^\s,]+)/;
const ON_AGENT_END_RE = /\[AgentReporter\]\s*\[([0-9a-f]+)\]\s*onAgentEnd:.*?\brequestId=([^\s,]+)/;
const USAGE_LINE_RE = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2}\.\d+).*?\[AgentReporter\]\s*\[([0-9a-f]+)\]\s*Agent execution successful with usage:\s*(\{.*\})\s*$/;
const FALLBACK_RATES: TokenModelRates = { input: 0.5, cacheRead: 0.1, output: 2.0 };

const MODEL_RATE_RULES: ReadonlyArray<readonly [(m: string) => boolean, TokenModelRates]> = [
  [(m) => m.includes('opus'), { input: 5.0, cacheRead: 0.5, output: 25.0 }],
  [(m) => m.includes('sonnet') || m.includes('claude-4') || m.includes('claude-3.7') || m.includes('claude-3-5'), { input: 3.0, cacheRead: 0.3, output: 15.0 }],
  [(m) => m.includes('haiku'), { input: 1.0, cacheRead: 0.1, output: 5.0 }],
  [(m) => m.includes('gemini') && m.includes('pro'), { input: 1.25, cacheRead: 0.125, output: 10.0 }],
  [(m) => m.includes('gemini'), { input: 0.3, cacheRead: 0.03, output: 2.5 }],
  [(m) => m.includes('gpt-5') || m.includes('codex'), { input: 1.25, cacheRead: 0.125, output: 10.0 }],
  [(m) => m.includes('gpt-4.1') || /\bo[134](?:\b|-)/.test(m), { input: 2.0, cacheRead: 0.5, output: 8.0 }],
  [(m) => m.includes('gpt-4o'), { input: 2.5, cacheRead: 1.25, output: 10.0 }],
  [(m) => m.includes('deepseek'), { input: 0.28, cacheRead: 0.028, output: 0.42 }],
  [(m) => m.includes('glm'), { input: 0.5, cacheRead: 0.1, output: 2.0 }],
  [(m) => m.includes('kimi') || m.includes('moonshot'), { input: 0.6, cacheRead: 0.15, output: 2.5 }],
  [(m) => m.includes('minimax'), { input: 0.3, cacheRead: 0.03, output: 1.2 }],
  [(m) => m.includes('qwen'), { input: 0.4, cacheRead: 0.08, output: 1.6 }],
  [(m) => m.includes('hunyuan') || /\bhy[34]\b|^hy-/.test(m), { input: 0.35, cacheRead: 0.07, output: 1.4 }]
];

const modelRateCache = new Map<string, TokenModelRates>();

export function getModelRates(modelId: string): TokenModelRates {
  const key = String(modelId || '');
  const hit = modelRateCache.get(key);
  if (hit) return hit;
  const m = key.replace(/^(?:custom-local|custom):/i, '').trim().toLowerCase();
  let res = FALLBACK_RATES;
  for (const [match, rates] of MODEL_RATE_RULES) if (match(m)) { res = rates; break; }
  if (modelRateCache.size > 256) modelRateCache.clear();
  modelRateCache.set(key, res);
  return res;
}

export function computeWeightedTokens(input: number, cacheRead: number, output: number): number {
  return Math.round(Math.max(0, input) + 0.1 * Math.max(0, cacheRead) + 6 * Math.max(0, output));
}

export function estimateModelCostUsd(
  modelId: string, input: number, cacheRead: number, cacheWrite: number, output: number
): { costUsd: number; savedByCacheUsd: number } {
  const r = getModelRates(modelId);
  const costUsd = (
    Math.max(0, input) * r.input +
    Math.max(0, cacheRead) * r.cacheRead +
    Math.max(0, cacheWrite) * (r.cacheWrite ?? r.input * 1.25) +
    Math.max(0, output) * r.output
  ) / 1_000_000;
  return { costUsd, savedByCacheUsd: (Math.max(0, cacheRead) * Math.max(0, r.input - r.cacheRead)) / 1_000_000 };
}

const toNonNegInt = (val: unknown): number => { const n = Number(val); return Number.isFinite(n) && n > 0 ? Math.round(n) : 0; };
const toUtc8Date = (epochMs: number): string => new Date(epochMs + 8 * 3600_000).toISOString().slice(0, 10);
const pct1 = (num: number, den: number): number => (den > 0 ? Math.round((num / den) * 1000) / 10 : 0);

function recentUtc8Dates(nowMs: number, days: number): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < days; i++) out.add(toUtc8Date(nowMs - i * 86_400_000));
  return out;
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw < 1e12 ? raw * 1000 : raw;
  if (typeof raw === 'string' && raw.trim()) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) return asNum < 1e12 ? asNum * 1000 : asNum;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return fallbackMs;
}

function safeStatFile(filePath: string): fs.Stats | null {
  try { const st = fs.lstatSync(filePath); return !st.isSymbolicLink() && st.isFile() ? st : null; }
  catch { return null; }
}
const safeReaddirNames = (dirPath: string): string[] => { try { return fs.readdirSync(dirPath); } catch { return []; } };
const isRealDir = (dirPath: string): boolean => { try { const st = fs.lstatSync(dirPath); return !st.isSymbolicLink() && st.isDirectory(); } catch { return false; } };

function readRangeSync(filePath: string, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
      const n = fs.readSync(fd, buf, total, length - total, offset + total);
      if (n <= 0) break;
      total += n;
    }
    return total === length ? buf : buf.subarray(0, total);
  } finally {
    fs.closeSync(fd);
  }
}

const computeHeadSig = (buf: Buffer): string =>
  crypto.createHash('sha1').update(buf.subarray(0, Math.min(buf.length, HEAD_SIG_BYTES))).digest('hex');

function readFileHeadSig(filePath: string, size: number): string {
  try { return computeHeadSig(readRangeSync(filePath, 0, Math.min(size, HEAD_SIG_BYTES))); }
  catch { return ''; }
}

const IDE_FAST_RE = /identity=\{"uid":"|currentUid:|Model prepared:|ModelProvider initialized|max_tokens resolved:|onAgentEnd:|Agent execution successful with usage:/g;
const JSONL_FAST_RE = /"usage"|"rawUsage"/g;

function countNewlines(text: string, from: number, to: number): number {
  let count = 0;
  let idx = text.indexOf('\n', from);
  while (idx !== -1 && idx < to) {
    count++;
    idx = text.indexOf('\n', idx + 1);
  }
  return count;
}

function emptyBucket(): TokenPeriodBucket {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0, weighted: 0, total: 0, calls: 0, cacheHitPct: 0, costUsd: 0, savedByCacheUsd: 0, credits: 0 };
}

function addMetrics(
  t: { input: number; cacheRead: number; cacheWrite: number; output: number; thinking: number; weighted: number; total: number; calls: number; costUsd: number; savedByCacheUsd: number; credits?: number },
  ev: ParsedTokenEvent, weighted: number, costUsd: number, savedByCacheUsd: number
): void {
  t.input += ev.input; t.cacheRead += ev.cacheRead; t.cacheWrite += ev.cacheWrite;
  t.output += ev.output; t.thinking += ev.thinking; t.weighted += weighted;
  t.total += ev.total; t.calls += 1; t.costUsd += costUsd; t.savedByCacheUsd += savedByCacheUsd;
  if (typeof t.credits === 'number') t.credits += ev.credits;
}

function collectIdeLogFiles(hostLogDirs: string[]): string[] {
  const files: string[] = [];
  const pushDirLogs = (dir: string) => {
    for (const name of safeReaddirNames(dir)) {
      if (!name.toLowerCase().endsWith('.log')) continue;
      const full = path.join(dir, name);
      if (safeStatFile(full)) files.push(full);
    }
  };
  for (const logRoot of hostLogDirs) {
    if (!isRealDir(logRoot)) continue;
    const directCopilot = path.join(logRoot, 'Tencent-Cloud.coding-copilot');
    if (isRealDir(directCopilot)) pushDirLogs(directCopilot);
    for (const sessName of safeReaddirNames(logRoot)) {
      if (!SESSION_DIR_RE.test(sessName)) continue;
      const sessDir = path.join(logRoot, sessName);
      if (!isRealDir(sessDir)) continue;
      for (const winName of safeReaddirNames(sessDir)) {
        const copilotDir = path.join(sessDir, winName, 'exthost', 'Tencent-Cloud.coding-copilot');
        if (isRealDir(copilotDir)) pushDirLogs(copilotDir);
      }
    }
  }
  return Array.from(new Set(files));
}

function collectJsonlFiles(roots: Array<{ dir: string; source: TokenSource }>): Array<{ file: string; source: TokenSource }> {
  const out: Array<{ file: string; source: TokenSource }> = [];
  const walk = (dir: string, source: TokenSource, depth: number) => {
    if (depth > 5 || !isRealDir(dir)) return;
    for (const name of safeReaddirNames(dir)) {
      const full = path.join(dir, name);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(full, source, depth + 1);
        else if (st.isFile() && name.toLowerCase().endsWith('.jsonl')) out.push({ file: full, source });
      } catch { /* skip unreadable */ }
    }
  };
  for (const { dir, source } of roots) walk(dir, source, 0);
  return out;
}

function defaultIdeState(): IdeParseState {
  return { firstUid: '', currentUid: '', lastModel: { id: 'unknown', name: 'unknown' }, agentModels: {}, agentRequestIds: {} };
}

function parseIdeChunk(text: string, state: IdeParseState): ParsedTokenEvent[] {
  const events: ParsedTokenEvent[] = [];
  IDE_FAST_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IDE_FAST_RE.exec(text)) !== null) {
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    const nl = text.indexOf('\n', m.index);
    const lineEnd = nl === -1 ? text.length : (nl > lineStart && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl);
    IDE_FAST_RE.lastIndex = nl === -1 ? text.length : nl + 1;
    const line = text.slice(lineStart, lineEnd);

    if (line.includes('uid') || line.includes('Uid')) {
      for (const re of UID_PATTERNS) {
        const um = re.exec(line);
        if (um) { state.currentUid = um[1]; if (!state.firstUid) state.firstUid = um[1]; break; }
      }
    }
    if (line.includes('Model prepared:')) {
      const prep = MODEL_PREPARED_RE.exec(line);
      if (prep) {
        const info = { id: prep[3].trim(), name: prep[2].trim() || prep[3].trim() };
        state.agentModels[prep[1]] = info;
        state.lastModel = info;
        continue;
      }
    }
    if (line.includes('ModelProvider initialized')) {
      const init = MODEL_INIT_RE.exec(line);
      if (init) { const id = init[1].trim(); state.lastModel = { id, name: (init[2] || '').trim() || id }; continue; }
    }
    if (line.includes('max_tokens resolved:')) {
      const maxTok = MODEL_MAX_TOKENS_RE.exec(line);
      if (maxTok) { const id = maxTok[1].trim(); state.lastModel = { id, name: state.lastModel.id === id ? state.lastModel.name : id }; continue; }
    }
    if (line.includes('onAgentEnd:')) {
      const endM = ON_AGENT_END_RE.exec(line);
      if (endM) { state.agentRequestIds[endM[1]] = endM[2].trim(); continue; }
    }
    if (!line.includes('Agent execution successful with usage:')) continue;
    const um = USAGE_LINE_RE.exec(line);
    if (!um) continue;

    let usage: any;
    try { usage = JSON.parse(um[4]); } catch { continue; }
    if (!usage || typeof usage !== 'object') continue;

    const agentId = um[3];
    const cacheRead = toNonNegInt(usage.cacheTokens ?? usage.cacheReadInputTokens ?? usage.cached_tokens);
    const cacheWrite = toNonNegInt(usage.cachedWriteTokens ?? usage.cacheCreationInputTokens);
    const rawInput = toNonNegInt(usage.inputTokens);
    const input = (usage.cachedMissTokens !== undefined && usage.cachedMissTokens !== null)
      ? toNonNegInt(usage.cachedMissTokens)
      : (rawInput >= cacheRead + cacheWrite ? rawInput - cacheRead - cacheWrite : rawInput);
    const output = toNonNegInt(usage.outputTokens);
    const thinking = toNonNegInt(usage.thinkingTokens ?? usage.reasoningTokens);
    const total = toNonNegInt(usage.totalTokens) || (input + cacheRead + cacheWrite + output);
    if (total <= 0) continue;

    const creditsNum = Number(usage.credit);
    const modelInfo = state.agentModels[agentId] || state.lastModel;
    const reqId = state.agentRequestIds[agentId] || '';
    if (reqId) delete state.agentRequestIds[agentId];

    events.push({
      date: um[1], uid: state.currentUid, source: 'ide', model: modelInfo.id, displayName: modelInfo.name,
      input, cacheRead, cacheWrite, output, thinking, total,
      credits: Number.isFinite(creditsNum) && creditsNum > 0 ? creditsNum : 0,
      dedupKey: reqId ? `ide:${reqId}` : `ide:${um[1]}|${um[2]}|${agentId}|${total}`
    });
  }
  return events;
}

function collectV51AuthLogFiles(hostLogDirs: string[]): string[] {
  const files: string[] = [];
  for (const logRoot of hostLogDirs) {
    if (!isRealDir(logRoot)) continue;
    for (const sessName of safeReaddirNames(logRoot)) {
      if (!SESSION_DIR_RE.test(sessName)) continue;
      const sessDir = path.join(logRoot, sessName);
      if (!isRealDir(sessDir)) continue;
      const mainLog = path.join(sessDir, 'main.log');
      if (safeStatFile(mainLog)) files.push(mainLog);
      for (const winName of safeReaddirNames(sessDir)) {
        const workerLog = path.join(sessDir, winName, 'codebuddyNativeChatWorker.log');
        if (safeStatFile(workerLog)) files.push(workerLog);
      }
    }
  }
  return Array.from(new Set(files));
}

function parseV51AuthLogFile(filePath: string): { uidPoints: UidTimelinePoint[]; sessionIds: string[] } {
  let text: string;
  try { text = fs.readFileSync(filePath, 'utf8'); } catch { return { uidPoints: [], sessionIds: [] }; }
  const uidPoints: UidTimelinePoint[] = [];
  const sessionSet = new Set<string>();
  V51_WORKER_FAST_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = V51_WORKER_FAST_RE.exec(text)) !== null) {
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    const nl = text.indexOf('\n', m.index);
    const lineEnd = nl === -1 ? text.length : (nl > lineStart && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl);
    V51_WORKER_FAST_RE.lastIndex = nl === -1 ? text.length : nl + 1;
    const line = text.slice(lineStart, lineEnd);

    const um = V51_UID_LINE_RE.exec(line);
    if (um) {
      const tm = V51_LOG_TS_RE.exec(line);
      if (tm) {
        const tsMs = Date.parse(`${tm[1]}T${tm[2]}`);
        if (Number.isFinite(tsMs)) uidPoints.push({ tsMs, uid: um[1] });
      }
    }
    const sm = V51_SESSION_ID_RE.exec(line);
    if (sm) sessionSet.add(sm[1].toLowerCase());
  }
  return { uidPoints, sessionIds: Array.from(sessionSet) };
}

function lookupUidAtTime(timeline: UidTimelinePoint[], tsMs: number): string {
  if (!timeline.length || !Number.isFinite(tsMs) || tsMs <= 0) return '';
  let lo = 0;
  let hi = timeline.length - 1;
  let best = -1;
  const ceiling = tsMs + 10_000;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (timeline[mid].tsMs <= ceiling) { best = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  if (best >= 0 && tsMs - timeline[best].tsMs <= ATTRIBUTION_MAX_GAP_MS) return timeline[best].uid;
  if (best < 0 && timeline[0].tsMs - tsMs <= 30_000) return timeline[0].uid;
  return '';
}

function parseJsonlChunk(
  text: string, normPath: string, source: TokenSource, fallbackMtimeMs: number, startLine: number, sessionId: string = ''
): { events: ParsedTokenEvent[]; nextLine: number } {
  const events: ParsedTokenEvent[] = [];
  if (!text.length) return { events, nextLine: startLine };
  let countedPos = 0;
  let lineAtPos = startLine;
  JSONL_FAST_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JSONL_FAST_RE.exec(text)) !== null) {
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    const nl = text.indexOf('\n', m.index);
    const lineEnd = nl === -1 ? text.length : (nl > lineStart && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl);
    JSONL_FAST_RE.lastIndex = nl === -1 ? text.length : nl + 1;
    const line = text.slice(lineStart, lineEnd);

    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;

    const u = obj.message?.usage || obj.providerData?.rawUsage || obj.providerData?.usage || obj.usage;
    if (!u || typeof u !== 'object') continue;

    const cacheRead = toNonNegInt(u.cacheTokens ?? u.cache_read_input_tokens ?? u.cacheReadInputTokens ?? u.cached_tokens ?? u.prompt_tokens_details?.cached_tokens);
    const cacheWrite = toNonNegInt(u.cachedWriteTokens ?? u.cache_creation_input_tokens ?? u.cacheCreationInputTokens);
    const rawInput = toNonNegInt(u.inputTokens ?? u.input_tokens ?? u.prompt_tokens);
    const output = toNonNegInt(u.outputTokens ?? u.output_tokens ?? u.completion_tokens);
    const thinking = toNonNegInt(u.thinkingTokens ?? u.reasoningTokens ?? u.reasoning_tokens ?? u.output_tokens_details?.reasoning_tokens);
    const reportedTotal = toNonNegInt(u.totalTokens ?? u.total_tokens);

    let input: number;
    if (u.cachedMissTokens !== undefined && u.cachedMissTokens !== null) input = toNonNegInt(u.cachedMissTokens);
    else if (u.cacheMissTokens !== undefined && u.cacheMissTokens !== null) input = toNonNegInt(u.cacheMissTokens);
    else if (reportedTotal > 0 && rawInput + output === reportedTotal && rawInput >= cacheRead + cacheWrite) input = rawInput - cacheRead - cacheWrite;
    else input = rawInput;

    const total = reportedTotal || (input + cacheRead + cacheWrite + output);
    if (total <= 0) continue;

    const model = String(obj.providerData?.model || obj.providerData?.requestModelId || obj.model || obj.message?.model || 'unknown').trim() || 'unknown';
    const tsMs = parseTimestampMs(obj.timestamp ?? obj.createdAt ?? obj.time, fallbackMtimeMs);
    const msgId = String(obj.providerData?.messageId || obj.providerData?.traceId || obj.message?.id || obj.requestId || obj.id || '').trim();

    let dedupKey: string;
    if (msgId) {
      dedupKey = `${source}:${msgId}`;
    } else {
      lineAtPos += countNewlines(text, countedPos, lineStart);
      countedPos = lineStart;
      dedupKey = `${source}:${normPath}:${lineAtPos}`;
    }

    events.push({
      date: toUtc8Date(tsMs), uid: 'unattributed', source, model, displayName: model,
      input, cacheRead, cacheWrite, output, thinking, total, credits: 0, dedupKey,
      tsMs, ...(sessionId ? { sessionId } : {})
    });
  }
  const nextLine = lineAtPos + countNewlines(text, countedPos, text.length - 1) + 1;
  return { events, nextLine };
}

function scanFileWithIncrementalCache(
  filePath: string, key: string, source: TokenSource, st: fs.Stats, cached: CachedFileEntry | undefined
): { entry: CachedFileEntry; dirty: boolean } {
  const sigMtime = Math.floor(st.mtimeMs);
  if (cached && cached.size === st.size && cached.mtimeMs === sigMtime && cached.source === source) {
    return { entry: cached, dirty: false };
  }

  // 增量快速路径：文件严格追加且头部指纹未变（防日志轮转复用旧偏移）
  const canAppend = Boolean(
    cached && cached.source === source && cached.headSig &&
    typeof cached.offset === 'number' && cached.offset > 0 && st.size > cached.offset &&
    (source !== 'ide' || cached.ideState) &&
    readFileHeadSig(filePath, st.size) === cached.headSig
  );
  if (canAppend && cached) {
    try {
      const deltaBuf = readRangeSync(filePath, cached.offset!, st.size - cached.offset!);
      // 若原文件末尾不带换行且本次追加不是以 \n 开头，回落全扫避免拼接半行出错
      const cleanBoundary = cached.offset === cached.size && (deltaBuf.length === 0 || deltaBuf[0] === 0x0a || cached.offset === st.size);
      const isNewlineTerminatedPrev = Boolean((cached as any).endedWithNl);
      if (isNewlineTerminatedPrev || cleanBoundary) {
        const deltaText = deltaBuf.toString('utf8');
        if (source === 'ide') {
          const state: IdeParseState = {
            firstUid: cached.ideState!.firstUid,
            currentUid: cached.ideState!.currentUid,
            lastModel: { ...cached.ideState!.lastModel },
            agentModels: { ...cached.ideState!.agentModels },
            agentRequestIds: { ...cached.ideState!.agentRequestIds }
          };
          const hadFirstUid = Boolean(state.firstUid);
          const added = parseIdeChunk(deltaText, state);
          const merged = cached.events.concat(added);
          if (!hadFirstUid && state.firstUid) {
            for (const ev of merged) if (!ev.uid || ev.uid === 'unattributed') ev.uid = state.firstUid;
          } else {
            for (const ev of added) if (!ev.uid) ev.uid = state.firstUid || 'unattributed';
          }
          const entry: CachedFileEntry & { endedWithNl?: boolean } = {
            size: st.size, mtimeMs: sigMtime, source, events: merged,
            offset: st.size, headSig: cached.headSig, ideState: state,
            endedWithNl: deltaBuf.length > 0 ? deltaBuf[deltaBuf.length - 1] === 0x0a : isNewlineTerminatedPrev
          };
          return { entry, dirty: true };
        }
        const rawBase = path.basename(filePath, '.jsonl').toLowerCase();
        const sid = UUID_RE.test(rawBase) ? rawBase : '';
        const parsed = parseJsonlChunk(deltaText, key, source, st.mtimeMs, cached.lineCount || 0, sid);
        const entry: CachedFileEntry & { endedWithNl?: boolean } = {
          size: st.size, mtimeMs: sigMtime, source, events: cached.events.concat(parsed.events),
          offset: st.size, headSig: cached.headSig, lineCount: parsed.nextLine,
          endedWithNl: deltaBuf.length > 0 ? deltaBuf[deltaBuf.length - 1] === 0x0a : isNewlineTerminatedPrev
        };
        return { entry, dirty: true };
      }
    } catch { /* 回退全量扫描 */ }
  }

  // 全量扫描路径
  let rawBuf: Buffer;
  try { rawBuf = fs.readFileSync(filePath); }
  catch { return { entry: { size: st.size, mtimeMs: sigMtime, source, events: [] }, dirty: true }; }

  const headSig = computeHeadSig(rawBuf);
  const endedWithNl = rawBuf.length > 0 && rawBuf[rawBuf.length - 1] === 0x0a;
  const text = rawBuf.toString('utf8');

  if (source === 'ide') {
    const state = defaultIdeState();
    const events = parseIdeChunk(text, state);
    for (const ev of events) if (!ev.uid) ev.uid = state.firstUid || 'unattributed';
    const entry: CachedFileEntry & { endedWithNl?: boolean } = {
      size: st.size, mtimeMs: sigMtime, source, events, offset: rawBuf.length, headSig, ideState: state, endedWithNl
    };
    return { entry, dirty: true };
  }

  const rawBase = path.basename(filePath, '.jsonl').toLowerCase();
  const sid = UUID_RE.test(rawBase) ? rawBase : '';
  const parsed = parseJsonlChunk(text, key, source, st.mtimeMs, 0, sid);
  const entry: CachedFileEntry & { endedWithNl?: boolean } = {
    size: st.size, mtimeMs: sigMtime, source, events: parsed.events, offset: rawBuf.length, headSig, lineCount: parsed.nextLine, endedWithNl
  };
  return { entry, dirty: true };
}

function isValidPersistedCache(data: unknown): data is PersistedLedgerCache {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const obj = data as Partial<PersistedLedgerCache>;
  return (obj.version === CACHE_VERSION || obj.version === 1) && Boolean(obj.files) && typeof obj.files === 'object' && !Array.isArray(obj.files);
}

export class TokenLedger {
  private options: TokenLedgerOptions;
  private cacheFilePath: string;
  private ttlMs: number;
  private cacheHealthy = true;
  private fileCache: Record<string, CachedFileEntry> | null = null;
  private authLogCache = new Map<string, { sig: string; uidPoints: UidTimelinePoint[]; sessionIds: string[] }>();
  private lastSummary: TokenLedgerSummary | null = null;
  private lastSummaryAt = 0;
  private inFlight: Promise<TokenLedgerSummary> | null = null;
  private disposed = false;

  constructor(options: TokenLedgerOptions = {}) {
    this.options = options;
    this.cacheFilePath = options.cacheFilePath || PATHS.TOKEN_LEDGER_FILE;
    this.ttlMs = Math.max(1000, options.ttlMs ?? DEFAULT_TTL_MS);
  }

  public getCachedSummary(): TokenLedgerSummary | null { return this.lastSummary; }
  public invalidate(): void { this.lastSummaryAt = 0; }
  public dispose(): void { this.disposed = true; this.inFlight = null; }

  public async getSummary(forceRescan: boolean = false): Promise<TokenLedgerSummary> {
    const now = this.nowMs();
    if (!forceRescan && this.lastSummary && now - this.lastSummaryAt < this.ttlMs) return this.lastSummary;
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.scanAndAggregate().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private nowMs(): number { return this.options.nowProvider ? this.options.nowProvider() : Date.now(); }

  private resolveScanRoots() {
    const home = os.homedir();
    const hostLogDirs = this.options.hostLogDirs ?? resolveHostDataDirs().map((d) => path.join(d, 'logs'));
    const cliDir = this.options.cliProjectsDir ?? path.join(home, '.codebuddy', 'projects');
    const wbDirs = this.options.workbuddyDirs ?? [path.join(home, '.workbuddy', 'projects'), path.join(home, '.workbuddy-ai', 'projects')];
    return {
      hostLogDirs,
      jsonlRoots: [{ dir: cliDir, source: 'cli' as const }, ...wbDirs.map((dir) => ({ dir, source: 'workbuddy' as const }))]
    };
  }

  private ensureCacheLoaded(): Record<string, CachedFileEntry> {
    if (this.fileCache) return this.fileCache;
    const res = readJsonFileSafe<unknown>(this.cacheFilePath);
    if (res.status === 'missing') {
      this.cacheHealthy = true;
      this.fileCache = {};
    } else if (res.status === 'ok' && isValidPersistedCache(res.data)) {
      this.cacheHealthy = true;
      // v1 -> v2 无损升级：丢弃不含 tsMs/sessionId 的旧缓存并重建，不触发损坏熔断
      this.fileCache = res.data.version === CACHE_VERSION ? { ...res.data.files } : {};
    } else {
      console.warn(`[BuddyRelay][TokenLedger] 缓存读取异常，已启用损坏拒写保护: ${res.status === 'error' ? res.error.message : '缓存结构无效'}`);
      this.cacheHealthy = false;
      this.fileCache = {};
    }
    return this.fileCache;
  }

  private buildV51AttributionIndex(hostLogDirs: string[]): V51AttributionIndex {
    const ideSessionIds = new Set<string>();
    const sessionTimelines = new Map<string, UidTimelinePoint[]>();
    const globalTimeline: UidTimelinePoint[] = [];
    const authFiles = collectV51AuthLogFiles(hostLogDirs);
    const activeKeys = new Set<string>();

    for (const f of authFiles) {
      const st = safeStatFile(f);
      if (!st) continue;
      const key = normalizeCacheKey(f);
      activeKeys.add(key);
      const sig = `${st.size}:${Math.floor(st.mtimeMs)}`;
      let parsed = this.authLogCache.get(key);
      if (!parsed || parsed.sig !== sig) {
        const res = parseV51AuthLogFile(f);
        parsed = { sig, ...res };
        this.authLogCache.set(key, parsed);
      }
      if (parsed.uidPoints.length > 0) globalTimeline.push(...parsed.uidPoints);
      for (const sid of parsed.sessionIds) {
        ideSessionIds.add(sid);
        if (parsed.uidPoints.length > 0) {
          const list = sessionTimelines.get(sid) || [];
          list.push(...parsed.uidPoints);
          sessionTimelines.set(sid, list);
        }
      }
    }
    for (const k of this.authLogCache.keys()) if (!activeKeys.has(k)) this.authLogCache.delete(k);
    globalTimeline.sort((a, b) => a.tsMs - b.tsMs);
    for (const list of sessionTimelines.values()) list.sort((a, b) => a.tsMs - b.tsMs);
    return { ideSessionIds, sessionTimelines, globalTimeline };
  }

  private applyV51Attribution(events: ParsedTokenEvent[], index: V51AttributionIndex): ParsedTokenEvent[] {
    if (index.globalTimeline.length === 0 && index.ideSessionIds.size === 0) return events;
    return events.map((ev) => {
      if (ev.source !== 'cli' || (ev.uid && ev.uid !== 'unattributed')) return ev;
      const sid = ev.sessionId || '';
      const tsMs = ev.tsMs || 0;
      const isIdeSess = Boolean(sid && index.ideSessionIds.has(sid));
      const bySess = sid ? lookupUidAtTime(index.sessionTimelines.get(sid) || [], tsMs) : '';
      const byGlobal = !bySess && isIdeSess ? lookupUidAtTime(index.globalTimeline, tsMs) : '';
      const resolvedUid = bySess || byGlobal;
      if (!resolvedUid && !isIdeSess) return ev;
      return {
        ...ev,
        ...(resolvedUid ? { uid: resolvedUid } : {}),
        ...(isIdeSess ? { source: 'ide' as const } : {})
      };
    });
  }

  private async scanAndAggregate(): Promise<TokenLedgerSummary> {
    const startMs = Date.now();
    const now = this.nowMs();
    const cache = this.ensureCacheLoaded();
    const { hostLogDirs, jsonlRoots } = this.resolveScanRoots();
    const targets: Array<{ file: string; source: TokenSource }> = [
      ...collectIdeLogFiles(hostLogDirs).map((file) => ({ file, source: 'ide' as const })),
      ...collectJsonlFiles(jsonlRoots)
    ];

    let dirty = false;
    const activeKeys = new Set<string>();
    const byDedup = new Map<string, ParsedTokenEvent>();

    for (const target of targets) {
      if (this.disposed) break;
      const st = safeStatFile(target.file);
      if (!st) continue;
      const key = normalizeCacheKey(target.file);
      activeKeys.add(key);
      const res = scanFileWithIncrementalCache(target.file, key, target.source, st, cache[key]);
      if (res.dirty) { cache[key] = res.entry; dirty = true; }
      for (const ev of res.entry.events) {
        const prev = byDedup.get(ev.dedupKey);
        if (!prev || ev.total >= prev.total) byDedup.set(ev.dedupKey, ev);
      }
    }

    for (const k of Object.keys(cache)) if (!activeKeys.has(k)) { delete cache[k]; dirty = true; }

    if (dirty && this.cacheHealthy && !this.disposed) {
      try {
        withFileLockSync(this.cacheFilePath, () => atomicWriteJsonSync(this.cacheFilePath, { version: CACHE_VERSION, updatedAt: now, files: cache }, 0, false));
      } catch (err: any) {
        console.warn('[BuddyRelay][TokenLedger] 缓存写入失败:', err?.message || err);
      }
    }

    const attrIndex = this.buildV51AttributionIndex(hostLogDirs);
    const attributed = this.applyV51Attribution(Array.from(byDedup.values()), attrIndex);
    const summary = this.aggregateEvents(attributed, now, Date.now() - startMs);
    this.lastSummary = summary;
    this.lastSummaryAt = now;
    return summary;
  }

  private aggregateEvents(events: ParsedTokenEvent[], now: number, scanElapsedMs: number): TokenLedgerSummary {
    const todayKey = toUtc8Date(now);
    const set7d = recentUtc8Dates(now, 7);
    const set30d = recentUtc8Dates(now, 30);

    const todayBucket = emptyBucket();
    const bucket7d = emptyBucket();
    const bucket30d = emptyBucket();
    const allBucket = emptyBucket();
    const bySource: TokenLedgerSummary['bySource'] = {
      ide: { total: 0, weighted: 0, calls: 0, costUsd: 0 },
      cli: { total: 0, weighted: 0, calls: 0, costUsd: 0 },
      workbuddy: { total: 0, weighted: 0, calls: 0, costUsd: 0 }
    };
    const accTotals = new Map<string, { acc: AccountTokenSummary; todayIn: number; todayCache: number }>();
    const modelMap = new Map<string, TokenModelStat>();
    const dailyMap = new Map<string, TokenDailyPoint>();
    const sliceMap = new Map<string, TokenSlice>();

    for (const ev of events) {
      const weighted = computeWeightedTokens(ev.input, ev.cacheRead, ev.output);
      const { costUsd, savedByCacheUsd } = estimateModelCostUsd(ev.model, ev.input, ev.cacheRead, ev.cacheWrite, ev.output);

      addMetrics(allBucket, ev, weighted, costUsd, savedByCacheUsd);
      if (set30d.has(ev.date)) addMetrics(bucket30d, ev, weighted, costUsd, savedByCacheUsd);
      if (set7d.has(ev.date)) addMetrics(bucket7d, ev, weighted, costUsd, savedByCacheUsd);
      if (ev.date === todayKey) addMetrics(todayBucket, ev, weighted, costUsd, savedByCacheUsd);

      const src = bySource[ev.source];
      src.total += ev.total; src.weighted += weighted; src.calls += 1; src.costUsd += costUsd;

      if (ev.uid && ev.uid !== 'unattributed') {
        let entry = accTotals.get(ev.uid);
        if (!entry) {
          entry = {
            acc: { uid: ev.uid, todayTokens: 0, todayWeighted: 0, todayCostUsd: 0, todayCalls: 0, todayCacheHitPct: 0, totalTokens: 0, totalWeighted: 0, totalCostUsd: 0, totalCalls: 0 },
            todayIn: 0, todayCache: 0
          };
          accTotals.set(ev.uid, entry);
        }
        entry.acc.totalTokens += ev.total; entry.acc.totalWeighted += weighted; entry.acc.totalCostUsd += costUsd; entry.acc.totalCalls += 1;
        if (ev.date === todayKey) {
          entry.acc.todayTokens += ev.total; entry.acc.todayWeighted += weighted; entry.acc.todayCostUsd += costUsd; entry.acc.todayCalls += 1;
          entry.todayIn += ev.input; entry.todayCache += ev.cacheRead;
        }
      }

      let ms = modelMap.get(ev.model);
      if (!ms) {
        ms = { model: ev.model, displayName: ev.displayName, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0, weighted: 0, total: 0, calls: 0, sharePct: 0, cacheHitPct: 0, costUsd: 0, savedByCacheUsd: 0 };
        modelMap.set(ev.model, ms);
      }
      addMetrics(ms, ev, weighted, costUsd, savedByCacheUsd);

      if (set30d.has(ev.date)) {
        let dp = dailyMap.get(ev.date);
        if (!dp) { dp = { date: ev.date, total: 0, weighted: 0, costUsd: 0, calls: 0, input: 0, cacheRead: 0, output: 0 }; dailyMap.set(ev.date, dp); }
        dp.total += ev.total; dp.weighted += weighted; dp.costUsd += costUsd; dp.calls += 1;
        dp.input += ev.input; dp.cacheRead += ev.cacheRead; dp.output += ev.output;
      }

      const sk = `${ev.date}|${ev.uid}|${ev.source}|${ev.model}`;
      let sl = sliceMap.get(sk);
      if (!sl) {
        sl = { date: ev.date, uid: ev.uid, source: ev.source, model: ev.model, displayName: ev.displayName, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0, total: 0, weighted: 0, calls: 0, costUsd: 0, savedByCacheUsd: 0 };
        sliceMap.set(sk, sl);
      }
      addMetrics(sl, ev, weighted, costUsd, savedByCacheUsd);
    }

    const perAccount: Record<string, AccountTokenSummary> = {};
    for (const [uid, entry] of accTotals) {
      entry.acc.todayCacheHitPct = pct1(entry.todayCache, entry.todayIn + entry.todayCache);
      perAccount[uid] = entry.acc;
    }

    const finalize = (b: TokenPeriodBucket): TokenPeriodBucket => ({ ...b, cacheHitPct: pct1(b.cacheRead, b.input + b.cacheRead) });
    const models = Array.from(modelMap.values())
      .map((m) => ({ ...m, cacheHitPct: pct1(m.cacheRead, m.input + m.cacheRead), sharePct: pct1(m.total, allBucket.total) }))
      .sort((a, b) => b.total - a.total);

    return {
      scannedAt: now, scanElapsedMs, todayKey, totalCalls: events.length, cacheHealthy: this.cacheHealthy,
      totals: { today: finalize(todayBucket), last7d: finalize(bucket7d), last30d: finalize(bucket30d), allTime: finalize(allBucket) },
      perAccount, bySource, models,
      daily30: Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date)),
      slices: Array.from(sliceMap.values()).sort((a, b) => b.date.localeCompare(a.date))
    };
  }
}
