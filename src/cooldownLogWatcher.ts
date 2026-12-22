import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as constants from './constants';
import { atomicWriteJsonSync, readJsonFileSafe, withFileLockSync } from './atomicFile';
import { readHostLoginUid } from './hostSession';

const { PATHS } = constants;

/**
 * 模型级 429 冷却与 5.0/5.1 运行态信号的被动监听（兼容 4.x / 5.0 / 5.1 agent-harness 全链路日志）。
 */
export interface CooldownEvent { modelId: string; resetAt: number; hitAt: number; requestId: string; }
export interface ModelQuotaSnapshot {
  modelId: string; usedPercent: number; remainPercent: number; resetAt: number; exhausted: boolean;
  status: 'exhausted' | 'low' | 'normal' | 'unused'; sharedModels?: string[]; updatedAt: number;
}
export interface ModelQuotaMeta { updatedAt: number; source: 'api'; unsupported?: boolean; error?: string; }
export interface CooldownEventFile {
  byUid: Record<string, Record<string, CooldownEvent>>;
  quotaByUid?: Record<string, Record<string, ModelQuotaSnapshot>>;
  quotaMetaByUid?: Record<string, ModelQuotaMeta>;
  seenRequestIds: string[];
  updatedAt: number;
  modelNames: Record<string, string>;
}
export interface ParsedErrorLine { code: number; model: string; message: string; requestId: string; hitAt: number; conversationId?: string; }
export interface CooldownLogWatcherOptions { hostLogDirs?: string[]; harnessLogsDir?: string; }

const ERROR_MARKER = '[ResultHandler.handleError] errorMessage ';
const USAGE_LOG_MARKER = 'Agent execution successful with usage:';
const EVENT_LINE_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \[error\] \[ResultHandler\.handleError\] errorMessage /;
const V5_ERROR_LINE_RE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}\.\d+) \[error\] \[AgentSessionManager\] execute ERROR:\s*conversationId=([^,\s]+),\s*errorCode=(\d+),\s*traceId=([^,\s]*),\s*message=(.+)$/;
const V5_SESSION_MODEL_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \[info\] \[IdeAgentSessionManager\] session config synced conversation=([^\s]+)\s+model=([^\s]+)/;
const V51_SESSION_MODEL_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \[info\] \[runtime\] applySessionModel conversation=([^\s]+)\s+model=([^\s]+)/;
const V51_CONFIG_MODEL_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \[info\] \[harness\] session\/set_config_option model=([^\s]+)\s+session=([^\s]+)/;
const V5_EXECUTE_SUCCESS_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \[info\] \[AgentSessionManager\] execute SUCCESS:/;
const V51_TURN_SETTLED_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \[info\] \[runtime\] turn settled conversation=([^\s]+)\s+stopReason=(end_turn|error)\b/;
const V51_PROMPT_ERROR_RE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}\.\d+) \[warning\] \[runtime\] WARN prompt finished with error stopReason=[^\s]+\s+conversation=([^\s]+)\s+request=([^\s]+)\s+code=(\d+)\b/;
const V5_RATE_LIMIT_PROGRESS_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \[info\] \[HTTP STATUS\] end POST \/v2\/chat\/rate-limit\/progress \| Status: 200/;
const HARNESS_LINE_PREFIX_RE = /^\[(\d{4})\/(\d{2})\/(\d{2}) (\d{2}:\d{2}:\d{2}\.\d+)\]\s+\[(?:Info|Warn|Warning|Error)\]\s+\[pid=\d+\]\s+(.+)$/;
const HARNESS_STREAM_429_RE = /^\[AgentService\] stream loop failed:\s*429\s+(.+?)(?:\s+\(([^/\s)]+)\/([^)\s]+)\))?\s*$/;
const HARNESS_SENDING_REQ_RE = /\[ModelProvider\] Sending request:[^\r\n]*\bmodel=([^\s,]+)/;
const HARNESS_DAY_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;
const INVALID_MODEL_NAME_RE = /(?:^|[\s,(])(?:code|err|error|status|http|timeout|rpc|errno)\s*[=:]|^-?\d+$|^\s*$/i;
const RATE_LIMIT_CODE = 6004;
const AUTH_EXPIRED_CODE = 3004;
const MAX_SEEN = 200;
const RATE_LIMIT_NOTIFY_MAX_AGE_MS = 5 * 60 * 1000;
const QUOTA_STALE_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const RESET_PATTERN = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\s+UTC([+-])(\d{1,2})(?::(\d{2}))?)?/;
const UID_PATTERNS = [
  /identity=\{"uid":"([0-9a-f-]{36})"/,
  /currentUid:\s*([0-9a-f-]{36})/,
  /\[AgentHarnessHost\] account\/provision state=authenticated uid=([0-9a-f-]{36})/,
  /\[BYOK-SWITCH\] (?:switched to|migrated \d+ catalog sessions to) uid=([0-9a-f-]{36})/,
  /Session restored from secret storage\.\s*uid:\s*([0-9a-f-]{36})/
];
const LINE_TS_RE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}\.\d+)/;
const UID_TIMELINE_MAX_GAP_MS = 72 * 3600_000;
const UID_TIMELINE_MAX_ENTRIES = 500;
const SESSION_DIR_PATTERN = /^\d{8}T\d{6}$/;

/** 过滤明显非模型展示名的脏串（如 RPC 报错片段 "code=-32602"） */
export function isValidModelDisplayName(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  const s = name.trim();
  if (!s || s.length > 64) return false;
  if (INVALID_MODEL_NAME_RE.test(s) || /[{}\[\]]/.test(s)) return false;
  return true;
}

export function sanitizeModelNames(raw?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, name] of Object.entries(raw)) {
    const cleanId = String(id || '').trim();
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (cleanId && isValidModelDisplayName(cleanName)) out[cleanId] = cleanName;
  }
  return out;
}

let cooldownCache: { filePath: string; mtimeMs: number; size: number; data: CooldownEventFile } | null = null;

function cloneNestedRecord<T extends Record<string, any>>(src?: Record<string, Record<string, T>>): Record<string, Record<string, T>> {
  const out: Record<string, Record<string, T>> = {};
  if (!src) return out;
  for (const uid of Object.keys(src)) {
    const inner = src[uid];
    const copy: Record<string, T> = {};
    for (const k of Object.keys(inner)) {
      const v = inner[k];
      copy[k] = Array.isArray((v as any)?.sharedModels) ? { ...v, sharedModels: [...(v as any).sharedModels] } : { ...v };
    }
    out[uid] = copy;
  }
  return out;
}

function cloneCooldownFile(src: CooldownEventFile): CooldownEventFile {
  const quotaMetaByUid: Record<string, ModelQuotaMeta> = {};
  if (src.quotaMetaByUid) for (const uid of Object.keys(src.quotaMetaByUid)) quotaMetaByUid[uid] = { ...src.quotaMetaByUid[uid] };
  return {
    byUid: cloneNestedRecord(src.byUid),
    quotaByUid: cloneNestedRecord(src.quotaByUid),
    quotaMetaByUid,
    seenRequestIds: src.seenRequestIds.slice(),
    updatedAt: src.updatedAt,
    modelNames: { ...src.modelNames }
  };
}

export function parseResetAt(msg: string): number {
  const m = RESET_PATTERN.exec(msg || '');
  if (!m) throw new Error(`429 响应里没有可解析的重置时刻: ${msg}`);
  const [, ys, mos, ds, hs, mis, ss, sign, offH, offM] = m;
  const offsetMinutes = sign ? (Number(offH) * 60 + Number(offM || 0)) * (sign === '+' ? 1 : -1) : 8 * 60;
  const epoch = Date.UTC(Number(ys), Number(mos) - 1, Number(ds), Number(hs), Number(mis), Number(ss)) - offsetMinutes * 60_000;
  if (!Number.isFinite(epoch)) throw new Error(`429 响应里的重置时刻不是有效时间: ${msg}`);
  return epoch;
}

export function parseErrorLine(line: string): ParsedErrorLine | null {
  if (!EVENT_LINE_RE.test(line)) return null;
  const raw = line.slice(line.indexOf(ERROR_MARKER) + ERROR_MARKER.length).trim();
  let obj: any;
  try { obj = JSON.parse(raw); }
  catch (err: any) { throw new Error(`宿主日志 errorMessage 不是合法 JSON: ${err.message} | ${raw.slice(0, 160)}`); }
  const e = obj?.error;
  if (!e || typeof e !== 'object') return null;
  return { code: Number(e.code), model: String(e.model || ''), message: String(e.message || ''), requestId: String(e.requestId || obj.requestId || ''), hitAt: Number(obj.createTime) || Date.now() };
}

export function parseV5ErrorLine(
  line: string, conversationModels?: ReadonlyMap<string, string>, fallbackModel: string = ''
): ParsedErrorLine | null {
  const m = V5_ERROR_LINE_RE.exec(line);
  if (!m) return null;
  const [, datePart, timePart, conversationId, codeStr, traceId, message] = m;
  const code = Number(codeStr);
  if (!Number.isFinite(code)) return null;
  const ts = Date.parse(`${datePart}T${timePart}`);
  return {
    code,
    model: (conversationModels?.get(conversationId) || fallbackModel || '').trim(),
    message: message.trim(),
    requestId: traceId && traceId !== 'undefined' ? traceId : `v5:${conversationId}:${datePart}T${timePart}`,
    hitAt: Number.isFinite(ts) ? ts : Date.now(),
    conversationId
  };
}

export function extractV5SessionModel(line: string): { conversationId: string; modelId: string } | null {
  const m = V5_SESSION_MODEL_RE.exec(line) || V51_SESSION_MODEL_RE.exec(line);
  if (m) {
    const conversationId = m[1].trim();
    const modelId = m[2].trim();
    return conversationId && modelId && !modelId.startsWith('custom-local:') ? { conversationId, modelId } : null;
  }
  const cfg = V51_CONFIG_MODEL_RE.exec(line);
  if (cfg) {
    const modelId = cfg[1].trim();
    const conversationId = cfg[2].trim();
    return conversationId && modelId && !modelId.startsWith('custom-local:') ? { conversationId, modelId } : null;
  }
  return null;
}

/** 解析 CodeBuddy 5.1.0 agent-harness 的 429 限流失败行（含精确重置时刻） */
export function parseHarnessStream429Line(
  line: string,
  pendingByReq?: ReadonlyMap<string, { model: string; conversationId?: string }>,
  conversationModels?: ReadonlyMap<string, string>,
  fallbackModel: string = ''
): ParsedErrorLine | null {
  const pre = HARNESS_LINE_PREFIX_RE.exec(line);
  if (!pre) return null;
  const [, ys, mos, ds, timePart, body] = pre;
  const sm = HARNESS_STREAM_429_RE.exec(body);
  if (!sm) return null;
  const msg = sm[1].trim();
  const reqId = (sm[2] || '').trim();
  const convId = (sm[3] || '').trim();
  const pending = (reqId && pendingByReq?.get(reqId)) || (convId && pendingByReq?.get(convId)) || undefined;
  const model = (pending?.model || (convId && conversationModels?.get(convId)) || fallbackModel || '').trim();
  const ts = Date.parse(`${ys}-${mos}-${ds}T${timePart}`);
  return {
    code: RATE_LIMIT_CODE,
    model,
    message: msg,
    requestId: reqId || `harness:${convId || 'unknown'}:${ys}-${mos}-${ds}T${timePart}`,
    hitAt: Number.isFinite(ts) ? ts : Date.now(),
    ...(convId ? { conversationId: convId } : {})
  };
}

export function parseV51PromptErrorLine(
  line: string, conversationModels?: ReadonlyMap<string, string>, fallbackModel: string = ''
): ParsedErrorLine | null {
  const m = V51_PROMPT_ERROR_RE.exec(line);
  if (!m) return null;
  const [, datePart, timePart, conversationId, reqId, codeStr] = m;
  const code = Number(codeStr);
  if (!Number.isFinite(code)) return null;
  const ts = Date.parse(`${datePart}T${timePart}`);
  return {
    code,
    model: (conversationModels?.get(conversationId) || fallbackModel || '').trim(),
    message: `code=${code}`,
    requestId: reqId && reqId !== 'undefined' ? reqId : `v51:${conversationId}:${datePart}T${timePart}`,
    hitAt: Number.isFinite(ts) ? ts : Date.now(),
    conversationId
  };
}

export function extractUid(line: string): string {
  for (const re of UID_PATTERNS) {
    const m = re.exec(line);
    if (m) return m[1];
  }
  return '';
}

function validateCooldownFile(parsed: any): CooldownEventFile {
  if (!parsed || typeof parsed !== 'object' || !parsed.byUid || typeof parsed.byUid !== 'object' || !Array.isArray(parsed.seenRequestIds) || typeof parsed.updatedAt !== 'number') {
    throw new Error('模型冷却记录文件结构异常');
  }
  const checkMap = (val: any, label: string) => {
    if (val !== undefined && (!val || typeof val !== 'object' || Array.isArray(val))) throw new Error(label);
  };
  if (parsed.modelNames !== undefined && (!parsed.modelNames || typeof parsed.modelNames !== 'object')) throw new Error('模型冷却记录里的显示名表结构异常');
  checkMap(parsed.quotaByUid, '模型冷却记录里的免费额度快照结构异常');
  checkMap(parsed.quotaMetaByUid, '模型冷却记录里的免费额度元数据异常');
  parsed.modelNames = sanitizeModelNames(parsed.modelNames || {});
  parsed.quotaByUid = parsed.quotaByUid || {};
  parsed.quotaMetaByUid = parsed.quotaMetaByUid || {};
  return parsed as CooldownEventFile;
}

/** 读取冷却/免费额度文件（stat 指纹未变时走进程内快照缓存，文件损坏/缺失语义严格不变） */
export function loadCooldownEvents(): CooldownEventFile {
  const target = PATHS.COOLDOWN_EVENTS_FILE;
  try {
    const st = fs.statSync(target);
    if (cooldownCache && cooldownCache.filePath === target && cooldownCache.mtimeMs === st.mtimeMs && cooldownCache.size === st.size) {
      return cloneCooldownFile(cooldownCache.data);
    }
    const res = readJsonFileSafe<any>(target);
    if (res.status === 'missing') {
      cooldownCache = null;
      return { byUid: {}, quotaByUid: {}, quotaMetaByUid: {}, seenRequestIds: [], updatedAt: 0, modelNames: {} };
    }
    if (res.status === 'error') { cooldownCache = null; throw res.error; }
    const valid = validateCooldownFile(res.data);
    cooldownCache = { filePath: target, mtimeMs: st.mtimeMs, size: st.size, data: cloneCooldownFile(valid) };
    return valid;
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      cooldownCache = null;
      return { byUid: {}, quotaByUid: {}, quotaMetaByUid: {}, seenRequestIds: [], updatedAt: 0, modelNames: {} };
    }
    cooldownCache = null;
    throw err;
  }
}

export function pruneAndSaveCooldownEvents(file: CooldownEventFile): CooldownEventFile {
  const now = Date.now();
  for (const uid of Object.keys(file.byUid)) {
    for (const model of Object.keys(file.byUid[uid])) if (!(file.byUid[uid][model].resetAt > now)) delete file.byUid[uid][model];
    if (Object.keys(file.byUid[uid]).length === 0) delete file.byUid[uid];
  }
  if (file.quotaByUid) {
    for (const uid of Object.keys(file.quotaByUid)) {
      const map = file.quotaByUid[uid];
      if (!map || typeof map !== 'object') { delete file.quotaByUid[uid]; continue; }
      for (const model of Object.keys(map)) {
        const snap = map[model];
        if (!snap || (snap.resetAt > 0 && snap.resetAt <= now) || (!(snap.resetAt > 0) && now - (snap.updatedAt || 0) > QUOTA_STALE_MAX_AGE_MS)) {
          delete map[model];
        }
      }
      if (Object.keys(map).length === 0) delete file.quotaByUid[uid];
    }
  }
  file.modelNames = sanitizeModelNames(file.modelNames);
  file.seenRequestIds = file.seenRequestIds.slice(-MAX_SEEN);
  file.updatedAt = now;
  atomicWriteJsonSync(PATHS.COOLDOWN_EVENTS_FILE, file, 2);
  try {
    const st = fs.statSync(PATHS.COOLDOWN_EVENTS_FILE);
    cooldownCache = { filePath: PATHS.COOLDOWN_EVENTS_FILE, mtimeMs: st.mtimeMs, size: st.size, data: cloneCooldownFile(file) };
  } catch {
    cooldownCache = null;
  }
  return file;
}

function resolveHostLogDirs(): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string) => {
    if (!dir) return;
    const norm = path.resolve(dir);
    if (!seen.has(norm)) { seen.add(norm); dirs.push(dir); }
  };
  try {
    const dataDirs: unknown = typeof (constants as any).resolveHostDataDirs === 'function' ? (constants as any).resolveHostDataDirs() : null;
    if (Array.isArray(dataDirs)) {
      for (const d of dataDirs) {
        if (typeof d === 'string' && d.trim()) {
          const t = d.trim();
          add(path.basename(t).toLowerCase() === 'logs' ? t : path.join(t, 'logs'));
        }
      }
    }
  } catch { /* fallback below */ }
  add(PATHS.HOST_LOGS_DIR);
  return dirs.length > 0 ? dirs : [PATHS.HOST_LOGS_DIR];
}

export class CooldownLogWatcher extends EventEmitter {
  private watchers: fs.FSWatcher[] = [];
  private watchedDirs = new Set<string>();
  private offsets = new Map<string, number>();
  private tails = new Map<string, string>();
  private uids = new Map<string, string>();
  private lastKnownUid = '';
  private lastKnownUidTs = 0;
  private uidTimeline: Array<{ tsMs: number; uid: string }> = [];
  private uidTimelineDirty = false;
  private conversationModels = new Map<string, Map<string, string>>();
  private globalConvModels = new Map<string, string>();
  private pendingHarness429 = new Map<string, { model: string; conversationId?: string }>();
  private lastModels = new Map<string, string>();
  private knownFiles = new Set<string>();
  private pendingFiles = new Set<string>();
  private pendingTimer: NodeJS.Timeout | null = null;
  private started = false;
  private modelNames: Record<string, string> = {};
  private seenAuthErrorIds = new Set<string>();
  private options: CooldownLogWatcherOptions;

  constructor(options: CooldownLogWatcherOptions = {}) {
    super();
    this.options = options;
  }

  private resolveConfiguredHostLogDirs(): string[] {
    return this.options.hostLogDirs ? this.options.hostLogDirs : resolveHostLogDirs();
  }

  private resolveHarnessLogsDir(): string {
    return this.options.harnessLogsDir !== undefined
      ? this.options.harnessLogsDir
      : path.join(os.homedir(), '.codebuddy', 'logs');
  }

  public start(): void {
    if (this.started) return;
    this.started = true;
    try {
      this.modelNames = loadCooldownEvents().modelNames;
      const logRoots = this.resolveConfiguredHostLogDirs().filter((dir) => fs.existsSync(dir));
      const sessions = this.collectActiveSessionDirs(logRoots);
      for (const dir of sessions) this.refreshLogFiles(dir, true);
      this.refreshHarnessLogFiles(true);
      if (logRoots.length === 0 && !fs.existsSync(this.resolveHarnessLogsDir())) {
        console.warn('[BuddyRelay] 宿主日志目录不存在，模型冷却被动记录未启动:', this.resolveConfiguredHostLogDirs().join(', '));
      }
    } catch (err: any) {
      console.warn('[BuddyRelay] 模型冷却被动记录启动失败:', err.message);
    }
  }

  private collectActiveSessionDirs(logRoots: string[]): string[] {
    const entries: Array<{ name: string; full: string }> = [];
    for (const root of logRoots) {
      try {
        for (const n of fs.readdirSync(root)) {
          if (SESSION_DIR_PATTERN.test(n)) entries.push({ name: n, full: path.join(root, n) });
        }
      } catch { /* ignore unreadable root */ }
    }
    // 跨多候选根（CN / Intl）时严格按会话目录时间戳全局排序取最近 4 个，杜绝数月前旧版日志倒灌覆盖当前 UID
    return entries.sort((a, b) => a.name.localeCompare(b.name)).slice(-4).map((e) => e.full);
  }

  private refreshHarnessLogFiles(isStartup: boolean): void {
    const root = this.resolveHarnessLogsDir();
    if (!root || !fs.existsSync(root)) return;
    this.watchHarnessRootDir(root);
    let dayDirs: string[];
    try {
      dayDirs = fs.readdirSync(root).filter((n) => HARNESS_DAY_DIR_RE.test(n)).sort().slice(-2).map((n) => path.join(root, n));
    } catch { return; }
    for (const dayDir of dayDirs) {
      try {
        for (const name of fs.readdirSync(dayDir)) {
          if (!name.endsWith('.log') || name.endsWith('.old.log')) continue;
          this.registerLogFile(path.join(dayDir, name), isStartup);
        }
      } catch { /* ignore */ }
    }
  }

  private watchHarnessRootDir(rootDir: string): void {
    const watchKey = `${rootDir}::harness-root`;
    if (this.watchedDirs.has(watchKey)) return;
    this.watchedDirs.add(watchKey);
    try {
      const watcher = fs.watch(rootDir, (_evt, filename) => {
        if (!filename || HARNESS_DAY_DIR_RE.test(String(filename))) {
          this.refreshHarnessLogFiles(false);
        }
      });
      watcher.on('error', () => { /* ignore */ });
      this.watchers.push(watcher);
    } catch {
      this.watchedDirs.delete(watchKey);
    }
  }

  private registerLogFile(file: string, isStartup: boolean, exactName?: string): void {
    if (this.knownFiles.has(file)) return;
    this.knownFiles.add(file);
    try { this.consumeFile(file, true, !isStartup); }
    catch (err: any) { console.warn('[BuddyRelay] 冷却日志文件初次扫描失败:', file, err.message); }
    this.watchFile(file, exactName);
  }

  private refreshLogFiles(sessionDir: string, isStartup: boolean): void {
    if (!fs.existsSync(sessionDir)) return;
    const mainLog = path.join(sessionDir, 'main.log');
    if (fs.existsSync(mainLog)) {
      this.registerLogFile(mainLog, isStartup, 'main.log');
    }
    for (const w of fs.readdirSync(sessionDir)) {
      const workerFile = path.join(sessionDir, w, 'codebuddyNativeChatWorker.log');
      if (fs.existsSync(workerFile)) {
        this.registerLogFile(workerFile, isStartup, 'codebuddyNativeChatWorker.log');
      }
      const dir = path.join(sessionDir, w, 'exthost', 'Tencent-Cloud.coding-copilot');
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.log') || name.startsWith('agent-harness-')) continue;
        this.registerLogFile(path.join(dir, name), isStartup);
      }
    }
  }

  private watchFile(file: string, exactName?: string): void {
    const dir = path.dirname(file);
    const watchKey = exactName ? `${dir}::${exactName}` : dir;
    if (this.watchedDirs.has(watchKey)) return;
    this.watchedDirs.add(watchKey);
    try {
      const watcher = fs.watch(dir, (_evt, filename) => {
        if (exactName) {
          if (!filename || filename === exactName) this.scheduleConsume(file);
          return;
        }
        if (!filename || (filename.endsWith('.log') && !filename.endsWith('.old.log') && !filename.startsWith('agent-harness-'))) {
          this.scheduleConsume(filename ? path.join(dir, filename) : file);
        }
      });
      watcher.on('error', (err) => console.warn('[BuddyRelay] 冷却日志监听出错:', err));
      this.watchers.push(watcher);
    } catch (err: any) {
      this.watchedDirs.delete(watchKey);
      console.warn('[BuddyRelay] 冷却日志 watch 启动失败:', err.message);
    }
  }

  private scheduleConsume(file: string): void {
    this.pendingFiles.add(file);
    if (this.pendingTimer) return;
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      const files = Array.from(this.pendingFiles);
      this.pendingFiles.clear();
      try {
        for (const dir of this.collectActiveSessionDirs(this.resolveConfiguredHostLogDirs().filter((d) => fs.existsSync(d)))) {
          this.refreshLogFiles(dir, false);
        }
        this.refreshHarnessLogFiles(false);
      } catch (err: any) { console.warn('[BuddyRelay] 冷却日志文件扫描失败:', err.message); }
      for (const f of files) {
        try {
          const isNew = !this.knownFiles.has(f);
          if (isNew) this.knownFiles.add(f);
          this.consumeFile(f, isNew, true);
        } catch (err: any) { console.warn('[BuddyRelay] 冷却日志解析失败:', err.message); }
      }
    }, 150);
  }

  private consumeFile(file: string, initial: boolean, allowRateLimitEmit: boolean): void {
    let size: number;
    try { size = fs.statSync(file).size; } catch { return; }
    let prev = this.offsets.get(file);
    if (prev === undefined) prev = initial ? Math.max(0, size - 2 * 1024 * 1024) : size;
    if (size <= prev) { this.offsets.set(file, size); return; }
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.allocUnsafe(size - prev);
    let read = 0;
    try { read = fs.readSync(fd, buf, 0, buf.length, prev); } finally { fs.closeSync(fd); }
    this.offsets.set(file, prev + read);

    const combined = (this.tails.get(file) || '') + buf.subarray(0, read).toString('utf8');
    const lines = combined.split(/\r?\n/);
    const tail = lines.pop() || '';
    this.tails.set(file, tail.length > 16384 ? '' : tail);
    for (const line of lines) this.processLine(file, line, allowRateLimitEmit);
    if (initial && ((EVENT_LINE_RE.test(tail) && /\}\s*$/.test(tail)) || V5_ERROR_LINE_RE.test(tail) || V51_PROMPT_ERROR_RE.test(tail) || HARNESS_LINE_PREFIX_RE.test(tail))) {
      this.processLine(file, tail, allowRateLimitEmit);
      this.tails.set(file, '');
    }
  }

  private rememberConvModel(file: string, conversationId: string, modelId: string): void {
    const cid = conversationId.trim();
    const mid = modelId.trim();
    if (!mid || mid.startsWith('custom-local:')) return;
    this.lastModels.set(file, mid);
    if (!cid) return;
    let map = this.conversationModels.get(file);
    if (!map) { map = new Map<string, string>(); this.conversationModels.set(file, map); }
    map.set(cid, mid);
    if (map.size > 100) { const oldest = map.keys().next().value; if (oldest) map.delete(oldest); }
    this.globalConvModels.set(cid, mid);
    if (this.globalConvModels.size > 200) { const oldest = this.globalConvModels.keys().next().value; if (oldest) this.globalConvModels.delete(oldest); }
  }

  private recordUidPoint(uid: string, line: string): void {
    const tm = LINE_TS_RE.exec(line);
    const tsMs = tm ? Date.parse(`${tm[1]}T${tm[2]}`) : NaN;
    if (Number.isFinite(tsMs) && tsMs > 0) {
      if (tsMs >= this.lastKnownUidTs) { this.lastKnownUidTs = tsMs; this.lastKnownUid = uid; }
      const last = this.uidTimeline[this.uidTimeline.length - 1];
      if (!last || last.tsMs !== tsMs || last.uid !== uid) {
        if (last && tsMs < last.tsMs) this.uidTimelineDirty = true;
        this.uidTimeline.push({ tsMs, uid });
        if (this.uidTimeline.length > UID_TIMELINE_MAX_ENTRIES) {
          if (this.uidTimelineDirty) { this.uidTimeline.sort((a, b) => a.tsMs - b.tsMs); this.uidTimelineDirty = false; }
          this.uidTimeline = this.uidTimeline.slice(-UID_TIMELINE_MAX_ENTRIES);
        }
      }
    } else if (this.lastKnownUidTs === 0) {
      this.lastKnownUid = uid;
    }
  }

  private lookupTimelineUidAt(atMs: number): string {
    if (!Number.isFinite(atMs) || atMs <= 0 || this.uidTimeline.length === 0) return '';
    if (this.uidTimelineDirty) {
      this.uidTimeline.sort((a, b) => a.tsMs - b.tsMs);
      this.uidTimelineDirty = false;
    }
    let lo = 0;
    let hi = this.uidTimeline.length - 1;
    let best = -1;
    const ceiling = atMs + 5000;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.uidTimeline[mid].tsMs <= ceiling) { best = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (best >= 0 && atMs - this.uidTimeline[best].tsMs <= UID_TIMELINE_MAX_GAP_MS) {
      return this.uidTimeline[best].uid;
    }
    return '';
  }

  private resolveUidForFile(file: string, atMs?: number): { uid: string; confident: boolean } {
    const direct = this.uids.get(file) || '';
    if (direct) return { uid: direct, confident: true };
    if (atMs && atMs > 0) {
      const byTime = this.lookupTimelineUidAt(atMs);
      if (byTime) return { uid: byTime, confident: true };
    }
    if (this.lastKnownUid) return { uid: this.lastKnownUid, confident: false };
    try {
      const hostUid = readHostLoginUid();
      return { uid: hostUid, confident: false };
    } catch (err: any) {
      console.warn('[BuddyRelay] 读取宿主登录态失败:', err.message);
      return { uid: '', confident: false };
    }
  }

  private processHarnessLine(file: string, line: string, allowRateLimitEmit: boolean): boolean {
    const pre = HARNESS_LINE_PREFIX_RE.exec(line);
    if (!pre) return false;
    const body = pre[5];

    if (body.includes('[ModelProvider] Sending request:')) {
      const sm = HARNESS_SENDING_REQ_RE.exec(body);
      if (sm && sm[1] && !sm[1].startsWith('custom-local:')) this.lastModels.set(file, sm[1].trim());
      return true;
    }

    if (body.startsWith('{') && body.includes('"agent.model_call.completed"')) {
      try {
        const obj = JSON.parse(body);
        const modelId = typeof obj?.model === 'string' ? obj.model.trim() : '';
        const convId = typeof obj?.conversation_id === 'string' ? obj.conversation_id.trim() : '';
        const reqId = String(obj?.conversation_request_id || obj?.message_id || '').trim();
        if (modelId) this.rememberConvModel(file, convId, modelId);

        const is429 = Number(obj?.http_status_code) === 429 || obj?.error_category === 'quota' || obj?.error_subcategory === 'quota_token_limit';
        if (is429 && modelId) {
          const rec = { model: modelId, ...(convId ? { conversationId: convId } : {}) };
          if (reqId) this.pendingHarness429.set(reqId, rec);
          if (convId) this.pendingHarness429.set(convId, rec);
          if (this.pendingHarness429.size > 80) { const oldest = this.pendingHarness429.keys().next().value; if (oldest) this.pendingHarness429.delete(oldest); }
          if (allowRateLimitEmit) this.emit('quotaHint', { file, uid: this.resolveUidForFile(file).uid, reason: 'rate_limit_hit' });
        } else if (allowRateLimitEmit && obj?.result !== 'failed' && Number(obj?.total_tokens) > 0) {
          const uid = this.resolveUidForFile(file).uid;
          this.emit('usageLog', { file, uid });
          this.emit('quotaHint', { file, uid, reason: 'execute_success' });
        }
      } catch { /* ignore malformed harness json */ }
      return true;
    }

    if (body.includes('[AgentService] stream loop failed: 429')) {
      const mergedMap = this.conversationModels.get(file) || this.globalConvModels;
      const parsed = parseHarnessStream429Line(line, this.pendingHarness429, mergedMap, this.lastModels.get(file) || '');
      if (parsed) {
        if (allowRateLimitEmit) this.emit('quotaHint', { file, uid: this.resolveUidForFile(file, parsed.hitAt).uid, reason: 'rate_limit_hit' });
        try { this.record(parsed, file, allowRateLimitEmit); }
        catch (err: any) { console.warn('[BuddyRelay] 5.1 429 记录写入失败（已跳过）:', err.message); }
      }
      return true;
    }
    return false;
  }

  private processLine(file: string, line: string, allowRateLimitEmit: boolean): void {
    if (!line) return;
    if (line.charCodeAt(0) === 91 && this.processHarnessLine(file, line, allowRateLimitEmit)) return;

    if (line.includes('uid') || line.includes('Uid')) {
      const uid = extractUid(line);
      if (uid) { this.uids.set(file, uid); this.recordUidPoint(uid, line); }
    }
    if (line.includes('model=') || line.includes('model: ')) this.learnModelName(line);

    if (line.includes('session config synced') || line.includes('applySessionModel') || line.includes('session/set_config_option model=')) {
      const v5Model = extractV5SessionModel(line);
      if (v5Model) this.rememberConvModel(file, v5Model.conversationId, v5Model.modelId);
    }

    if (allowRateLimitEmit) {
      const currentUid = this.uids.get(file) || '';
      if (line.includes(USAGE_LOG_MARKER)) this.emit('usageLog', { file, uid: currentUid });
      else if (line.includes('execute SUCCESS:') && V5_EXECUTE_SUCCESS_RE.test(line)) {
        this.emit('usageLog', { file, uid: currentUid });
        this.emit('quotaHint', { file, uid: currentUid, reason: 'execute_success' });
      } else if (line.includes('turn settled')) {
        const tm = V51_TURN_SETTLED_RE.exec(line);
        if (tm) {
          if (tm[2] === 'end_turn') this.emit('usageLog', { file, uid: currentUid });
          this.emit('quotaHint', { file, uid: currentUid, reason: tm[2] === 'error' ? 'execute_error' : 'execute_success' });
        }
      } else if (line.includes('rate-limit/progress') && V5_RATE_LIMIT_PROGRESS_RE.test(line)) {
        this.emit('quotaHint', { file, uid: currentUid, reason: 'rate_limit_progress' });
      }
    }

    let parsed: ParsedErrorLine | null = null;
    if (line.includes(ERROR_MARKER) && EVENT_LINE_RE.test(line)) {
      try { parsed = parseErrorLine(line); }
      catch (err: any) { console.warn('[BuddyRelay] 宿主 429 事件行解析失败（已跳过，不影响其他行）:', err.message); return; }
    } else if (line.includes('execute ERROR:') && V5_ERROR_LINE_RE.test(line)) {
      parsed = parseV5ErrorLine(line, this.conversationModels.get(file) || this.globalConvModels, this.lastModels.get(file) || '');
      if (allowRateLimitEmit) this.emit('quotaHint', { file, uid: this.uids.get(file) || '', reason: 'execute_error' });
    } else if (line.includes('prompt finished with error') && V51_PROMPT_ERROR_RE.test(line)) {
      parsed = parseV51PromptErrorLine(line, this.conversationModels.get(file) || this.globalConvModels, this.lastModels.get(file) || '');
      if (allowRateLimitEmit) {
        const reason = parsed?.code === RATE_LIMIT_CODE ? 'rate_limit_6004' : 'execute_error';
        this.emit('quotaHint', { file, uid: this.uids.get(file) || '', reason });
      }
    } else return;

    if (!parsed) return;
    if (parsed.code === AUTH_EXPIRED_CODE) {
      if (allowRateLimitEmit && Math.abs(Date.now() - parsed.hitAt) <= RATE_LIMIT_NOTIFY_MAX_AGE_MS) {
        if (parsed.requestId && this.seenAuthErrorIds.has(parsed.requestId)) return;
        if (parsed.requestId) {
          if (this.seenAuthErrorIds.size >= 100) this.seenAuthErrorIds.clear();
          this.seenAuthErrorIds.add(parsed.requestId);
        }
        const uid = this.resolveUidForFile(file, parsed.hitAt).uid;
        if (uid) this.emit('authExpired', { uid, requestId: parsed.requestId, conversationId: parsed.conversationId, hitAt: parsed.hitAt });
      }
      return;
    }
    if (parsed.code !== RATE_LIMIT_CODE) return;
    // 5.1.0 worker 层的 code=6004 行不带重置时间（精确重置时间由 agent-harness 日志补齐），此时已发 rate_limit_6004 quotaHint 强刷 API，不再报噪
    if (parsed.message === `code=${RATE_LIMIT_CODE}`) return;
    try { this.record(parsed, file, allowRateLimitEmit); }
    catch (err: any) { console.warn('[BuddyRelay] 429 记录写入失败（已跳过）:', err.message); }
  }

  private learnModelName(line: string): void {
    const byId = /model=([a-z0-9._-]+) \(([^)]+)\)/i.exec(line);
    const byName = !byId ? /model: ([A-Za-z0-9._-]+) \(([a-z0-9._-]+)\)/.exec(line) : null;
    const id = byId ? byId[1] : (byName ? byName[2] : '');
    const name = byId ? byId[2].trim() : (byName ? byName[1].trim() : '');
    if (!id || !isValidModelDisplayName(name) || this.modelNames[id] === name) return;
    this.modelNames[id] = name;
    try {
      withFileLockSync(PATHS.COOLDOWN_EVENTS_FILE, () => {
        const events = loadCooldownEvents();
        events.modelNames = sanitizeModelNames({ ...events.modelNames, ...this.modelNames });
        this.modelNames = events.modelNames;
        pruneAndSaveCooldownEvents(events);
      });
    } catch (err: any) { console.warn('[BuddyRelay] 模型显示名保存失败:', err.message); }
  }

  private record(parsed: ParsedErrorLine, file: string, allowRateLimitEmit: boolean): void {
    let resetAt: number;
    try { resetAt = parseResetAt(parsed.message); }
    catch (err: any) { console.warn('[BuddyRelay] 429 记录缺少可解析的重置时刻，已跳过:', err.message); return; }
    const resolved = this.resolveUidForFile(file, parsed.hitAt);
    // 无自带 UID 且时间轴无法确证的历史行，启动回扫时超过 5 分钟一律跳过，杜绝跨号误挂
    if (!resolved.confident && !allowRateLimitEmit && Math.abs(Date.now() - parsed.hitAt) > RATE_LIMIT_NOTIFY_MAX_AGE_MS) return;
    const uid = resolved.uid;
    if (!uid || !parsed.model) {
      console.warn(`[BuddyRelay] 429 记录缺少账号或模型标识，已跳过: uid=${uid || '未知'} model=${parsed.model || '未知'}`);
      return;
    }

    const updated = withFileLockSync<CooldownEventFile | null>(PATHS.COOLDOWN_EVENTS_FILE, () => {
      const events = loadCooldownEvents();
      if (parsed.requestId && events.seenRequestIds.includes(parsed.requestId)) return null;
      events.byUid[uid] = events.byUid[uid] || {};
      events.byUid[uid][parsed.model] = { modelId: parsed.model, resetAt, hitAt: parsed.hitAt, requestId: parsed.requestId };
      if (parsed.requestId) events.seenRequestIds.push(parsed.requestId);
      events.modelNames = sanitizeModelNames({ ...events.modelNames, ...this.modelNames });
      this.modelNames = events.modelNames;
      return pruneAndSaveCooldownEvents(events);
    });
    if (!updated) return;

    this.emit('change', updated);
    const now = Date.now();
    const ageMs = now - parsed.hitAt;
    if (allowRateLimitEmit && Math.abs(ageMs) <= RATE_LIMIT_NOTIFY_MAX_AGE_MS && resetAt > now) {
      this.emit('rateLimit', { uid, model: parsed.model, resetAt, hitAt: parsed.hitAt });
    }
  }

  public stop(): void {
    for (const w of this.watchers) { try { w.close(); } catch { /* ignore */ } }
    this.watchers = [];
    this.watchedDirs.clear(); this.knownFiles.clear(); this.offsets.clear(); this.tails.clear();
    this.uids.clear(); this.lastKnownUid = ''; this.lastKnownUidTs = 0; this.uidTimeline = []; this.uidTimelineDirty = false;
    this.conversationModels.clear(); this.globalConvModels.clear();
    this.pendingHarness429.clear(); this.lastModels.clear(); this.pendingFiles.clear();
    if (this.pendingTimer) { clearTimeout(this.pendingTimer); this.pendingTimer = null; }
    this.started = false;
  }
}
