import * as fs from 'fs';
import * as path from 'path';
import { PATHS } from './constants';
import { atomicWriteJsonSync, readJsonFileSafe, withFileLockSync } from './atomicFile';
import { t } from './i18n';

/** 跨窗口账号锁与调度 Leader 锁（withFileLockSync + atomicWriteJsonSync） */
interface LockEntry { windowId: string; windowName?: string; pid: number; ts: number; }
interface LockFile { locks: Record<string, LockEntry>; }
interface SchedulerLeaderEntry { sessionId: string; pid: number; ts: number; }

const HEARTBEAT_INTERVAL_MS = 30_000;
const STALE_THRESHOLD_MS = 90_000;
const DEFAULT_LEADER_TTL_MS = 90_000;

let _heartbeatTimer: NodeJS.Timeout | null = null;
let _currentWindowId = '';
let _currentWindowName = '';
let _currentLockedUid: string | null = null;

const getLockFilePath = (): string => process.env.BUDDYRELAY_LOCK_FILE || PATHS.LOCK_FILE;
const getLeaderFilePath = (): string => process.env.BUDDYRELAY_LEADER_FILE || path.join(PATHS.RELAY_DIR, 'scheduler-leader.json');
const getMySessionId = (): string => _currentWindowId || `pid-${process.pid}`;

function readLockFile(): LockFile {
  const res = readJsonFileSafe<Partial<LockFile>>(getLockFilePath());
  return res.status === 'ok' && res.data?.locks && typeof res.data.locks === 'object'
    ? { locks: res.data.locks as Record<string, LockEntry> }
    : { locks: {} };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err: any) { return Boolean(err && err.code === 'EPERM'); }
}

function cleanStaleLocks(data: LockFile): boolean {
  const now = Date.now();
  let changed = false;
  for (const [uid, entry] of Object.entries(data.locks)) {
    if (!entry || typeof entry !== 'object' || now - entry.ts > STALE_THRESHOLD_MS || !isPidAlive(entry.pid)) {
      delete data.locks[uid];
      changed = true;
    }
  }
  return changed;
}

function getValidOtherLocks(): Array<[string, LockEntry]> {
  let data = readLockFile();
  if (cleanStaleLocks({ locks: { ...data.locks } })) {
    try {
      const lockFile = getLockFilePath();
      data = withFileLockSync(lockFile, () => {
        const latest = readLockFile();
        if (cleanStaleLocks(latest)) atomicWriteJsonSync(lockFile, latest);
        return latest;
      });
    } catch { /* ignore */ }
  }
  const now = Date.now();
  return Object.entries(data.locks).filter(([, e]) => e.pid !== process.pid && now - e.ts <= STALE_THRESHOLD_MS && isPidAlive(e.pid));
}

export function initAccountLock(windowId: string, windowName?: string): void {
  _currentWindowId = windowId || `pid-${process.pid}`;
  _currentWindowName = windowName || '';
}

export function acquireLock(uid: string): void {
  if (!uid) return;
  const lockFile = getLockFilePath();
  try {
    withFileLockSync(lockFile, () => {
      const data = readLockFile();
      cleanStaleLocks(data);
      if (_currentLockedUid && _currentLockedUid !== uid && data.locks[_currentLockedUid]?.pid === process.pid) {
        delete data.locks[_currentLockedUid];
      }
      data.locks[uid] = { windowId: _currentWindowId, windowName: _currentWindowName || undefined, pid: process.pid, ts: Date.now() };
      _currentLockedUid = uid;
      atomicWriteJsonSync(lockFile, data);
    });
  } catch (err) { console.warn('[accountLock] acquireLock error:', err); }
}

export function releaseLock(uid?: string): void {
  const target = uid || _currentLockedUid;
  if (!target) return;
  const lockFile = getLockFilePath();
  try {
    withFileLockSync(lockFile, () => {
      const data = readLockFile();
      const entry = data.locks[target];
      if (entry && entry.pid === process.pid) {
        delete data.locks[target];
        atomicWriteJsonSync(lockFile, data);
      }
    });
  } catch (err) { console.warn('[accountLock] releaseLock error:', err); }
  if (_currentLockedUid === target) _currentLockedUid = null;
}

export function getOtherLockedUids(): Set<string> { return new Set(getValidOtherLocks().map(([uid]) => uid)); }

export function getOtherLockedMap(): Record<string, { windowName: string; pid: number }> {
  const result: Record<string, { windowName: string; pid: number }> = {};
  for (const [uid, entry] of getValidOtherLocks()) {
    result[uid] = { windowName: entry.windowName || t('common.window', entry.windowId || entry.pid), pid: entry.pid };
  }
  return result;
}

export function startHeartbeat(): void {
  if (_heartbeatTimer) return;
  _heartbeatTimer = setInterval(() => {
    if (!_currentLockedUid) return;
    const lockFile = getLockFilePath();
    try {
      withFileLockSync(lockFile, () => {
        if (!_currentLockedUid) return;
        const data = readLockFile();
        cleanStaleLocks(data);
        const entry = data.locks[_currentLockedUid];
        if (entry && entry.pid === process.pid) entry.ts = Date.now();
        else if (!entry) data.locks[_currentLockedUid] = { windowId: _currentWindowId, windowName: _currentWindowName || undefined, pid: process.pid, ts: Date.now() };
        else _currentLockedUid = null;
        atomicWriteJsonSync(lockFile, data);
      });
    } catch (err) { console.warn('[accountLock] heartbeat error:', err); }
  }, HEARTBEAT_INTERVAL_MS);
  _heartbeatTimer.unref?.();
}

export function stopHeartbeat(): void {
  if (_heartbeatTimer) { clearInterval(_heartbeatTimer); _heartbeatTimer = null; }
}

export function isUidLocked(uid: string): boolean {
  const entry = uid ? readLockFile().locks[uid] : undefined;
  return Boolean(entry && Date.now() - entry.ts <= STALE_THRESHOLD_MS && isPidAlive(entry.pid));
}

export function tryClaimSchedulerLeader(ttlMs: number = DEFAULT_LEADER_TTL_MS): boolean {
  const leaderFile = getLeaderFilePath();
  const mySessionId = getMySessionId();
  const effectiveTtl = Math.max(1_000, ttlMs);
  try {
    return withFileLockSync(leaderFile, () => {
      const now = Date.now();
      const res = readJsonFileSafe<Partial<SchedulerLeaderEntry>>(leaderFile);
      if (res.status === 'ok' && res.data && typeof res.data.pid === 'number' && typeof res.data.ts === 'number') {
        const isMine = res.data.sessionId === mySessionId && res.data.pid === process.pid;
        if (!isMine && now - res.data.ts <= effectiveTtl && isPidAlive(res.data.pid)) return false;
      }
      atomicWriteJsonSync(leaderFile, { sessionId: mySessionId, pid: process.pid, ts: now });
      return true;
    });
  } catch (err) { console.warn('[accountLock] tryClaimSchedulerLeader error:', err); return false; }
}

export function releaseSchedulerLeader(): void {
  const leaderFile = getLeaderFilePath();
  const mySessionId = getMySessionId();
  try {
    withFileLockSync(leaderFile, () => {
      const res = readJsonFileSafe<Partial<SchedulerLeaderEntry>>(leaderFile);
      if (res.status === 'ok' && res.data?.sessionId === mySessionId && res.data?.pid === process.pid) {
        try { fs.unlinkSync(leaderFile); } catch (err: any) { if (err?.code !== 'ENOENT') throw err; }
      }
    });
  } catch (err) { console.warn('[accountLock] releaseSchedulerLeader error:', err); }
}

export function isSchedulerLeader(ttlMs: number = DEFAULT_LEADER_TTL_MS): boolean {
  const res = readJsonFileSafe<Partial<SchedulerLeaderEntry>>(getLeaderFilePath());
  return Boolean(res.status === 'ok' && res.data && typeof res.data.ts === 'number' &&
    res.data.sessionId === getMySessionId() && res.data.pid === process.pid && Date.now() - res.data.ts <= Math.max(1_000, ttlMs));
}
