import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import * as constants from './constants';
import { atomicWriteJsonSync, readJsonFileSafe, withFileLockSync } from './atomicFile';
import { readHostLoginUid } from './hostSession';

const { PATHS } = constants;

/**
 * 模型级 429 冷却与 5.0.0 运行态信号的被动监听（兼容 4.x 与 5.0.0 双版本日志）。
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

const ERROR_MARKER = '[ResultHandler.handleError] errorMessage ';
const USAGE_LOG_MARKER = 'Agent execution successful with usage:';
const EVENT_LINE_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \[error\] \[ResultHandler\.handleError\] errorMessage /;
const V5_ERROR_LINE_RE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}\.\d+) \[error\] \[AgentSessionManager\] execute ERROR:\s*conversationId=([^,\s]+),\s*errorCode=(\d+),\s*traceId=([^,\s]*),\s*message=(.+)$/;
const V5_SESSION_MODEL_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \[info\] \[IdeAgentSessionManager\] session config synced conversation=([^\s]+)\s+model=([^\s]+)/;
const V5_EXECUTE_SUCCESS_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \[info\] \[AgentSessionManager\] execute SUCCESS:/;
const V5_RATE_LIMIT_PROGRESS_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ \[info\] \[HTTP STATUS\] end POST \/v2\/chat\/rate-limit\/progress \| Status: 200/;
const RATE_LIMIT_CODE = 6004;
const MAX_SEEN = 200;
const RATE_LIMIT_NOTIFY_MAX_AGE_MS = 5 * 60 * 1000;
const QUOTA_STALE_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const RESET_PATTERN = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\s+UTC([+-])(\d{1,2})(?::(\d{2}))?)?/;
const UID_PATTERNS = [/identity=\{"uid":"([0-9a-f-]{36})"/, /currentUid:\s*([0-9a-f-]{36})/];
const SESSION_DIR_PATTERN = /^\d{8}T\d{6}$/;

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
  const m = V5_SESSION_MODEL_RE.exec(line);
  if (!m) return null;
  const conversationId = m[1].trim();
  const modelId = m[2].trim();
  return conversationId && modelId && !modelId.startsWith('custom-local:') ? { conversationId, modelId } : null;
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
  parsed.modelNames = parsed.modelNames || {};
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
  private conversationModels = new Map<string, Map<string, string>>();
  private lastModels = new Map<string, string>();
  private knownFiles = new Set<string>();
  private pendingFiles = new Set<string>();
  private pendingTimer: NodeJS.Timeout | null = null;
  private started = false;
  private modelNames: Record<string, string> = {};

  public start(): void {
    if (this.started) return;
    this.started = true;
    try {
      const logRoots = resolveHostLogDirs().filter((dir) => fs.existsSync(dir));
      if (logRoots.length === 0) { console.warn('[BuddyRelay] 宿主日志目录不存在，模型冷却被动记录未启动:', resolveHostLogDirs().join(', ')); return; }
      const sessions = this.collectActiveSessionDirs(logRoots);
      if (sessions.length === 0) { console.warn('[BuddyRelay] 宿主日志目录里没有近期会话，模型冷却被动记录未启动:', logRoots.join(', ')); return; }
      this.modelNames = loadCooldownEvents().modelNames;
      for (const dir of sessions) this.refreshLogFiles(dir, true);
    } catch (err: any) {
      console.warn('[BuddyRelay] 模型冷却被动记录启动失败:', err.message);
    }
  }

  private collectActiveSessionDirs(logRoots: string[]): string[] {
    const dirs: string[] = [];
    for (const root of logRoots) {
      try { dirs.push(...fs.readdirSync(root).filter((n) => SESSION_DIR_PATTERN.test(n)).sort().slice(-4).map((n) => path.join(root, n))); }
      catch { /* ignore unreadable root */ }
    }
    return dirs;
  }

  private refreshLogFiles(sessionDir: string, isStartup: boolean): void {
    if (!fs.existsSync(sessionDir)) return;
    for (const w of fs.readdirSync(sessionDir)) {
      const dir = path.join(sessionDir, w, 'exthost', 'Tencent-Cloud.coding-copilot');
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.log') || name.startsWith('agent-harness-')) continue;
        const file = path.join(dir, name);
        if (this.knownFiles.has(file)) continue;
        this.knownFiles.add(file);
        try { this.consumeFile(file, true, !isStartup); }
        catch (err: any) { console.warn('[BuddyRelay] 冷却日志文件初次扫描失败:', file, err.message); }
        this.watchFile(file);
      }
    }
  }

  private watchFile(file: string): void {
    const dir = path.dirname(file);
    if (this.watchedDirs.has(dir)) return;
    this.watchedDirs.add(dir);
    try {
      const watcher = fs.watch(dir, (_evt, filename) => {
        if (!filename || (filename.endsWith('.log') && !filename.startsWith('agent-harness-'))) {
          this.scheduleConsume(filename ? path.join(dir, filename) : file);
        }
      });
      watcher.on('error', (err) => console.warn('[BuddyRelay] 冷却日志监听出错:', err));
      this.watchers.push(watcher);
    } catch (err: any) {
      this.watchedDirs.delete(dir);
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
        for (const dir of this.collectActiveSessionDirs(resolveHostLogDirs().filter((d) => fs.existsSync(d)))) {
          this.refreshLogFiles(dir, false);
        }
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
    if (initial && ((EVENT_LINE_RE.test(tail) && /\}\s*$/.test(tail)) || V5_ERROR_LINE_RE.test(tail))) {
      this.processLine(file, tail, allowRateLimitEmit);
      this.tails.set(file, '');
    }
  }

  private processLine(file: string, line: string, allowRateLimitEmit: boolean): void {
    if (!line) return;
    if (line.includes('uid') || line.includes('Uid')) {
      const uid = extractUid(line);
      if (uid) this.uids.set(file, uid);
    }
    if (line.includes('model=') || line.includes('model: ')) this.learnModelName(line);

    if (line.includes('session config synced')) {
      const v5Model = extractV5SessionModel(line);
      if (v5Model) {
        let map = this.conversationModels.get(file);
        if (!map) { map = new Map<string, string>(); this.conversationModels.set(file, map); }
        map.set(v5Model.conversationId, v5Model.modelId);
        if (map.size > 100) { const oldest = map.keys().next().value; if (oldest) map.delete(oldest); }
        this.lastModels.set(file, v5Model.modelId);
      }
    }

    if (allowRateLimitEmit) {
      const currentUid = this.uids.get(file) || '';
      if (line.includes(USAGE_LOG_MARKER)) this.emit('usageLog', { file, uid: currentUid });
      else if (line.includes('execute SUCCESS:') && V5_EXECUTE_SUCCESS_RE.test(line)) {
        this.emit('usageLog', { file, uid: currentUid });
        this.emit('quotaHint', { file, uid: currentUid, reason: 'execute_success' });
      } else if (line.includes('rate-limit/progress') && V5_RATE_LIMIT_PROGRESS_RE.test(line)) {
        this.emit('quotaHint', { file, uid: currentUid, reason: 'rate_limit_progress' });
      }
    }

    let parsed: ParsedErrorLine | null = null;
    if (line.includes(ERROR_MARKER) && EVENT_LINE_RE.test(line)) {
      try { parsed = parseErrorLine(line); }
      catch (err: any) { console.warn('[BuddyRelay] 宿主 429 事件行解析失败（已跳过，不影响其他行）:', err.message); return; }
    } else if (line.includes('execute ERROR:') && V5_ERROR_LINE_RE.test(line)) {
      parsed = parseV5ErrorLine(line, this.conversationModels.get(file), this.lastModels.get(file) || '');
      if (allowRateLimitEmit) this.emit('quotaHint', { file, uid: this.uids.get(file) || '', reason: 'execute_error' });
    } else return;

    if (!parsed || parsed.code !== RATE_LIMIT_CODE) return;
    try { this.record(parsed, file, allowRateLimitEmit); }
    catch (err: any) { console.warn('[BuddyRelay] 429 记录写入失败（已跳过）:', err.message); }
  }

  private learnModelName(line: string): void {
    const byId = /model=([a-z0-9._-]+) \(([^)]+)\)/i.exec(line);
    const byName = !byId ? /model: ([A-Za-z0-9._-]+) \(([a-z0-9._-]+)\)/.exec(line) : null;
    const id = byId ? byId[1] : (byName ? byName[2] : '');
    const name = byId ? byId[2].trim() : (byName ? byName[1].trim() : '');
    if (!id || !name || this.modelNames[id] === name) return;
    this.modelNames[id] = name;
    try {
      withFileLockSync(PATHS.COOLDOWN_EVENTS_FILE, () => {
        const events = loadCooldownEvents();
        events.modelNames = { ...events.modelNames, ...this.modelNames };
        this.modelNames = events.modelNames;
        pruneAndSaveCooldownEvents(events);
      });
    } catch (err: any) { console.warn('[BuddyRelay] 模型显示名保存失败:', err.message); }
  }

  private record(parsed: ParsedErrorLine, file: string, allowRateLimitEmit: boolean): void {
    let resetAt: number;
    try { resetAt = parseResetAt(parsed.message); }
    catch (err: any) { console.warn('[BuddyRelay] 429 记录缺少可解析的重置时刻，已跳过:', err.message); return; }
    let uid = this.uids.get(file) || '';
    if (!uid) {
      try { uid = readHostLoginUid(); } catch (err: any) { console.warn('[BuddyRelay] 读取宿主登录态失败:', err.message); }
    }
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
      events.modelNames = { ...events.modelNames, ...this.modelNames };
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
    this.uids.clear(); this.conversationModels.clear(); this.lastModels.clear(); this.pendingFiles.clear();
    if (this.pendingTimer) { clearTimeout(this.pendingTimer); this.pendingTimer = null; }
    this.started = false;
  }
}
