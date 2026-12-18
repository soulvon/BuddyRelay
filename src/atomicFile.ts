/**
 * 原子文件读写与跨进程可重入文件锁原语（零 vscode 依赖）
 * - 读失败 = 未知（区分 missing 与 error），绝不伪造为空默认值
 * - 写操作一律走同目录唯一临时文件单次 open+write+fsync+close -> renameSync（Windows 退避重试）
 * - 跨进程 read-modify-write 一律经由 wx 排他锁文件序列化，支持同进程重入与死锁/超龄清理
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export type SafeJsonReadResult<T> =
  | { status: 'ok'; data: T }
  | { status: 'missing' }
  | { status: 'error'; error: Error; rawPreview?: string };

export interface AtomicWriteOptions {
  encoding?: BufferEncoding;
  mode?: number;
  fsync?: boolean;
}

interface LockRecord { pid: number; ts: number; token: string; }

const READ_RETRY_DELAYS_MS = [15, 30, 60] as const;
const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100, 200] as const;
const RETRYABLE_IO_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const FSYNC_IGNORE_CODES = new Set(['EINVAL', 'ENOTSUP', 'EROFS', 'EBADF']);
const STALE_LOCK_AGE_MS = 10_000;
const activeInProcessLocks = new Map<string, number>();
let tmpSeq = 0;

export function normalizeCacheKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback */ }
  }
}

const getErrnoCode = (err: unknown): string =>
  err && typeof err === 'object' && 'code' in err ? String((err as NodeJS.ErrnoException).code || '') : '';

const toError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return getErrnoCode(err) === 'EPERM'; }
}

function safeUnlinkTmp(tmpPath: string): void {
  try { fs.unlinkSync(tmpPath); }
  catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') console.warn(`[atomicFile] 清理临时文件失败 ${tmpPath}: ${toError(err).message}`);
  }
}

function readLockMetadata(lockPath: string): { record: Partial<LockRecord> | null; ageMs: number; missing: boolean } {
  try {
    const stat = fs.statSync(lockPath);
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    let record: Partial<LockRecord> | null = null;
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') record = parsed as Partial<LockRecord>;
      } catch { /* 锁文件可能正在写入或损坏 */ }
    }
    const ts = typeof record?.ts === 'number' && Number.isFinite(record.ts) ? record.ts : stat.mtimeMs;
    return { record, ageMs: Date.now() - ts, missing: false };
  } catch (err) {
    return { record: null, ageMs: 0, missing: getErrnoCode(err) === 'ENOENT' };
  }
}

/** 安全读取并解析 JSON 文件（最多重试 3 次），严格区分缺失与损坏/权限异常。 */
export function readJsonFileSafe<T = unknown>(filePath: string): SafeJsonReadResult<T> {
  let buf: Buffer | null = null;
  for (let attempt = 0; attempt <= READ_RETRY_DELAYS_MS.length; attempt++) {
    try { buf = fs.readFileSync(filePath); break; }
    catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT') return { status: 'missing' };
      if (RETRYABLE_IO_CODES.has(code) && attempt < READ_RETRY_DELAYS_MS.length) {
        sleepSync(READ_RETRY_DELAYS_MS[attempt]);
        continue;
      }
      return { status: 'error', error: toError(err) };
    }
  }
  if (!buf) return { status: 'error', error: new Error('Read retries exhausted without buffer') };
  let text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try { return { status: 'ok', data: JSON.parse(text) as T }; }
  catch (err) { return { status: 'error', error: toError(err), rawPreview: text.slice(0, 200) }; }
}

/** Windows EPERM/EBUSY/EACCES 退避重试的原子重命名；失败清理 tmp 并抛错。 */
export function renameWithRetrySync(tmpFile: string, targetPath: string, maxRetries: number = 5): void {
  const retries = Math.max(0, maxRetries);
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try { fs.renameSync(tmpFile, targetPath); return; }
    catch (err) {
      lastErr = err;
      if (RETRYABLE_IO_CODES.has(getErrnoCode(err)) && attempt < retries) {
        sleepSync(RENAME_RETRY_DELAYS_MS[Math.min(attempt, RENAME_RETRY_DELAYS_MS.length - 1)]);
        continue;
      }
      break;
    }
  }
  safeUnlinkTmp(tmpFile);
  throw lastErr;
}

/** 进程安全原子写：写同目录唯一临时文件 -> fsync -> renameWithRetrySync。 */
export function atomicWriteFileSync(targetPath: string, content: string | Buffer, options: AtomicWriteOptions = {}): void {
  const encoding = options.encoding ?? 'utf8';
  const mode = options.mode ?? 0o600;
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const tmpPath = `${targetPath}.tmp_${process.pid}_${Date.now()}_${++tmpSeq}`;
  let fd: number | null = null;
  try {
    if (Buffer.isBuffer(content)) fs.writeFileSync(tmpPath, content, { mode });
    else fs.writeFileSync(tmpPath, content, { encoding, mode });
    if (options.fsync !== false && (mode & 0o200) !== 0) {
      try {
        fd = fs.openSync(tmpPath, 'r+');
        fs.fsyncSync(fd);
      } catch (err) {
        if (!FSYNC_IGNORE_CODES.has(getErrnoCode(err))) throw err;
      } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } fd = null; }
      }
    }
    renameWithRetrySync(tmpPath, targetPath);
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    safeUnlinkTmp(tmpPath);
  }
}

export function atomicWriteJsonSync(targetPath: string, value: unknown, indent: number = 2, fsync: boolean = true): void {
  atomicWriteFileSync(targetPath, JSON.stringify(value, null, indent), { encoding: 'utf8', mode: 0o600, fsync });
}

/** 跨进程 + 同进程可重入排他文件锁（基于 ${targetPath}.lock + O_EXCL 'wx'）。 */
export function withFileLockSync<T>(targetPath: string, fn: () => T, timeoutMs: number = 5000): T {
  const lockKey = normalizeCacheKey(targetPath);
  const currentDepth = activeInProcessLocks.get(lockKey) || 0;
  if (currentDepth > 0) {
    activeInProcessLocks.set(lockKey, currentDepth + 1);
    try { return fn(); } finally { activeInProcessLocks.set(lockKey, currentDepth); }
  }

  const lockPath = `${targetPath}.lock`;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const myRecord: LockRecord = { pid: process.pid, ts: Date.now(), token: crypto.randomBytes(8).toString('hex') };

  let acquired = false;
  let lastCode = '';
  while (!acquired) {
    let fd: number | null = null;
    try {
      myRecord.ts = Date.now();
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify(myRecord), 0, 'utf8');
      acquired = true;
    } catch (err) {
      lastCode = getErrnoCode(err);
      if (lastCode === 'EEXIST') {
        const meta = readLockMetadata(lockPath);
        if (meta.missing) continue;
        const holderPid = typeof meta.record?.pid === 'number' ? meta.record.pid : 0;
        if (meta.ageMs > STALE_LOCK_AGE_MS || (holderPid > 0 && !isProcessAlive(holderPid))) {
          try { fs.unlinkSync(lockPath); continue; }
          catch (uErr) { if (getErrnoCode(uErr) === 'ENOENT') continue; }
        }
      } else if (!RETRYABLE_IO_CODES.has(lastCode)) {
        throw err;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for file lock: ${lockPath} (${lastCode || 'LOCK_BUSY'})`);
      sleepSync(Math.min(25, remaining));
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    }
  }

  activeInProcessLocks.set(lockKey, 1);
  try {
    return fn();
  } finally {
    activeInProcessLocks.delete(lockKey);
    try {
      const current = JSON.parse(fs.readFileSync(lockPath, 'utf8').trim()) as Partial<LockRecord>;
      if (current.pid === myRecord.pid && current.token === myRecord.token) fs.unlinkSync(lockPath);
    } catch (err) {
      if (getErrnoCode(err) !== 'ENOENT') console.warn(`[atomicFile] 释放文件锁失败 ${lockPath}: ${toError(err).message}`);
    }
  }
}

/** 清理指定目录下超龄的残留临时文件（.tmp_* / .tmp.* / .part_*）。 */
export function cleanStaleTempFiles(dirPath: string, baseFileName?: string, maxAgeMs: number = 10 * 60 * 1000): number {
  let removed = 0;
  try {
    if (!fs.existsSync(dirPath)) return 0;
    const cutoff = Date.now() - maxAgeMs;
    const prefixes = baseFileName ? [`${baseFileName}.tmp_`, `${baseFileName}.tmp.`, `${baseFileName}.part_`] : null;
    for (const name of fs.readdirSync(dirPath)) {
      const matched = prefixes ? prefixes.some((p) => name.startsWith(p)) : /\.(?:tmp[_.]|part_)/.test(name);
      if (!matched) continue;
      const fullPath = path.join(dirPath, name);
      try {
        if (fs.statSync(fullPath).isFile() && fs.statSync(fullPath).mtimeMs <= cutoff) {
          fs.unlinkSync(fullPath);
          removed++;
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return removed;
}
