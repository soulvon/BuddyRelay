import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { PATHS } from './constants';
import { readJsonFileSafe } from './atomicFile';
import { extractEnterpriseInfo, parseJwtPayloadSafe, resolveEnterprisePaymentType } from './domain';
import { getVscodeSafe, isSupportedCodeBuddyHost } from './host';
import { readHostLoginIdentity } from './hostSession';
import type { AccountStore, CodeBuddyAccount } from './accountStore';

/**
 * 宿主 ↔ BuddyRelay 双向令牌同步与共享会话读取器（零 vscode 依赖）
 * - 根治宿主自动续期 / 休眠唤醒刷新一次性 RT 后，pool.json 滞留旧 RT 触发 Keycloak Reuse Detection 吊销
 * - 严格基于 JWT iat 单调递增合并，绝不用旧令牌覆盖新令牌，绝不跨账号/跨租户串写
 */

export interface HostTokenSnapshot {
  uid: string;
  enterpriseId?: string;
  enterpriseName?: string;
  accountType?: string;
  nickname?: string;
  email?: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  refreshExpiresAt?: number;
  refreshExpiresIn?: number;
  domain: string;
  lastRefreshTime?: number;
  source: 'byok-sync' | 'shared-auth';
}

export interface HostOwnershipOptions extends HostTokenSyncOptions {
  storageJsonPath?: string;
  watcherStatePath?: string;
  hostRunning?: boolean;
}

export interface HostTokenSyncOptions {
  syncFilePath?: string;
  sharedAuthDir?: string;
  isRefreshTokenRejected?: (rt: string) => boolean;
}

const SHARED_AUTH_CANDIDATES = [
  'Tencent-Cloud.genie-ide-cn@codebuddycn.info',
  'Tencent-Cloud.genie-ide-intl@codebuddy.info',
  'Tencent-Cloud.genie-ide-cn.info',
  'Tencent-Cloud.genie-ide-intl.info'
];

export function extractJwtIatSec(token?: string): number {
  const payload = parseJwtPayloadSafe(token);
  const iat = Number(payload?.iat);
  return Number.isFinite(iat) && iat > 0 ? iat : 0;
}

export function extractJwtExpMs(token?: string): number {
  const payload = parseJwtPayloadSafe(token);
  const exp = Number(payload?.exp);
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
}

/** 计算令牌稳定指纹（JWT 优先用 jti，非 JWT 用 sha256 前 16 位；绝不暴露原文） */
export function computeTokenFingerprint(token?: string): string {
  const trimmed = String(token || '').trim();
  if (!trimmed) return '';
  const payload = parseJwtPayloadSafe(trimmed);
  if (payload && typeof payload.jti === 'string' && payload.jti.trim()) {
    return `jti:${payload.jti.trim()}`;
  }
  return `sha:${crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 16)}`;
}

function normalizeTokenField(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s) return '';
  // 宿主部分字段存 "${uid}+${jwt}" 组合态，需剥离前缀还原纯 JWT
  const plusIdx = s.indexOf('+');
  if (plusIdx > 0 && s.slice(plusIdx + 1).startsWith('eyJ')) return s.slice(plusIdx + 1).trim();
  return s;
}

function normalizeTimestampMs(raw: unknown): number {
  let n = Number(raw || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n < 10_000_000_000) n *= 1000;
  return Math.round(n);
}

function normalizeExpiresAt(raw: unknown, accessToken: string): number {
  return normalizeTimestampMs(raw) || extractJwtExpMs(accessToken) || 0;
}

function extractStoredLastRefreshTime(account?: Pick<CodeBuddyAccount, 'authRaw'>): number {
  const raw = account?.authRaw && typeof account.authRaw === 'object' ? (account.authRaw as any) : null;
  const authObj = raw?.auth && typeof raw.auth === 'object' ? raw.auth : raw;
  return normalizeTimestampMs(authObj?.lastRefreshTime);
}

function parseSyncFilePayload(data: any): HostTokenSnapshot | null {
  if (!data || typeof data !== 'object') return null;
  const uid = String(data.uid || data.account?.uid || data.account?.id || '').trim();
  const accessToken = normalizeTokenField(data.accessToken || data.auth?.accessToken || data.token);
  const refreshToken = normalizeTokenField(data.refreshToken || data.auth?.refreshToken);
  if (!uid || (!accessToken && !refreshToken)) return null;
  const entId = String(data.enterpriseId || data.account?.enterpriseId || '').trim() || undefined;
  const domain = String(data.domain || data.auth?.domain || 'copilot.tencent.com').trim() || 'copilot.tencent.com';
  const refreshExpiresAt = normalizeTimestampMs(data.refreshExpiresAt || data.auth?.refreshExpiresAt) || undefined;
  const refreshExpiresIn = Number(data.refreshExpiresIn || data.auth?.refreshExpiresIn || 0) || undefined;
  return {
    uid,
    ...(entId ? { enterpriseId: entId } : {}),
    ...(data.enterpriseName || data.account?.enterpriseName ? { enterpriseName: String(data.enterpriseName || data.account?.enterpriseName).trim() } : {}),
    ...(data.accountType || data.account?.type ? { accountType: String(data.accountType || data.account?.type).trim() } : {}),
    ...(data.nickname || data.account?.nickname ? { nickname: String(data.nickname || data.account?.nickname).trim() } : {}),
    ...(data.email || data.account?.phoneNumber ? { email: String(data.email || data.account?.phoneNumber).trim() } : {}),
    accessToken,
    refreshToken,
    expiresAt: normalizeExpiresAt(data.expiresAt || data.auth?.expiresAt, accessToken),
    ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
    ...(refreshExpiresIn ? { refreshExpiresIn } : {}),
    domain,
    lastRefreshTime: normalizeTimestampMs(data.lastRefreshTime || data.syncedAt) || undefined,
    source: 'byok-sync'
  };
}

function parseSharedAuthPayload(data: any): HostTokenSnapshot | null {
  if (!data || typeof data !== 'object') return null;
  const acc = data.account && typeof data.account === 'object' ? data.account : {};
  const auth = data.auth && typeof data.auth === 'object' ? data.auth : {};
  const accessToken = normalizeTokenField(auth.accessToken || data.token || data.accessToken);
  const refreshToken = normalizeTokenField(auth.refreshToken || data.refreshToken);
  const jwt = parseJwtPayloadSafe(accessToken) || parseJwtPayloadSafe(refreshToken);
  const uid = String(acc.uid || acc.id || jwt?.sub || '').trim();
  if (!uid || !accessToken) return null;
  const entId = String(acc.enterpriseId || acc.enterprise_id || '').trim() || undefined;
  const domain = String(auth.domain || data.domain || 'copilot.tencent.com').trim() || 'copilot.tencent.com';
  const refreshExpiresAt = normalizeTimestampMs(auth.refreshExpiresAt || data.refreshExpiresAt) || undefined;
  const refreshExpiresIn = Number(auth.refreshExpiresIn || data.refreshExpiresIn || 0) || undefined;
  return {
    uid,
    ...(entId ? { enterpriseId: entId } : {}),
    ...(acc.enterpriseName ? { enterpriseName: String(acc.enterpriseName).trim() } : {}),
    ...(acc.type || acc.accountType ? { accountType: String(acc.type || acc.accountType).trim() } : {}),
    ...(typeof acc.nickname === 'string' && acc.nickname.trim() ? { nickname: acc.nickname.trim() } : {}),
    ...(typeof acc.phoneNumber === 'string' && acc.phoneNumber.trim() ? { email: acc.phoneNumber.trim() } : {}),
    accessToken,
    refreshToken,
    expiresAt: normalizeExpiresAt(auth.expiresAt || data.expiresAt, accessToken),
    ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
    ...(refreshExpiresIn ? { refreshExpiresIn } : {}),
    domain,
    lastRefreshTime: normalizeTimestampMs(auth.lastRefreshTime) || undefined,
    source: 'shared-auth'
  };
}

/** 收集宿主落盘的所有可读会话快照（byok-token-sync.json + SharedAuthFileWriter） */
export function collectHostTokenSnapshots(options: HostTokenSyncOptions = {}): HostTokenSnapshot[] {
  const out: HostTokenSnapshot[] = [];
  const syncPath = options.syncFilePath ?? PATHS.BYOK_TOKEN_SYNC_FILE;
  if (syncPath) {
    const res = readJsonFileSafe<any>(syncPath);
    if (res.status === 'ok') {
      const snap = parseSyncFilePayload(res.data);
      if (snap) out.push(snap);
    }
  }

  const sharedDir = options.sharedAuthDir ?? PATHS.SHARED_AUTH_DIR;
  if (sharedDir) {
    for (const name of SHARED_AUTH_CANDIDATES) {
      const fp = path.join(sharedDir, name);
      const res = readJsonFileSafe<any>(fp);
      if (res.status !== 'ok') continue;
      const snap = parseSharedAuthPayload(res.data);
      if (snap) out.push(snap);
    }
  }
  return out;
}

/** 判断宿主同步来的凭证是否严格新于当前号池中保存的凭证（单调递增防回退） */
export function isIncomingTokenNewer(
  current: Pick<CodeBuddyAccount, 'accessToken' | 'refreshToken' | 'expiresAt' | 'status' | 'authRaw'>,
  incoming: Pick<HostTokenSnapshot, 'accessToken' | 'refreshToken' | 'expiresAt' | 'lastRefreshTime'>
): boolean {
  const inAt = incoming.accessToken || '';
  const inRt = incoming.refreshToken || '';
  if (!inAt && !inRt) return false;
  if (inAt === (current.accessToken || '') && (!inRt || inRt === (current.refreshToken || ''))) return false;

  const curRtIat = extractJwtIatSec(current.refreshToken);
  const inRtIat = extractJwtIatSec(inRt);
  if (curRtIat > 0 && inRtIat > 0) {
    if (inRtIat < curRtIat) return false;
    if (inRtIat > curRtIat) return true;
  }

  const curAtIat = extractJwtIatSec(current.accessToken);
  const inAtIat = extractJwtIatSec(inAt);
  if (curAtIat > 0 && inAtIat > 0) {
    if (inAtIat < curAtIat) return false;
    if (inAtIat > curAtIat) return true;
  }

  const curExp = Number(current.expiresAt || 0);
  const inExp = Number(incoming.expiresAt || 0);
  if (inExp > 0 && curExp > 0 && inExp > curExp + 60_000) return true;

  const curLastRef = extractStoredLastRefreshTime(current);
  const inLastRef = normalizeTimestampMs(incoming.lastRefreshTime);
  if (inLastRef > 0 && curLastRef > 0 && inLastRef > curLastRef && (!inExp || inExp > Date.now())) return true;

  if (current.status === 'expired' && inRt && inRt !== current.refreshToken && (!inExp || inExp > Date.now())) return true;
  return false;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (err: any) { return err?.code === 'EPERM'; }
}

/**
 * 判断指定账号当前是否正由运行中的 CodeBuddy 宿主独占持有（对齐 Cockpit Tools desktop_owns_session）。
 * - 命中时后台预刷新调度器应跳过主动换票，将刷新权完全交由宿主 AuthMainService，防止双边争用一次性 RT 触发 Keycloak Reuse Detection 吊销。
 * - 纯 Node 离线测试（既无 vscode 宿主又无活 watcher PID）默认返回 false，不误伤单测。
 */
export function isHostOwnedActiveAccount(
  account?: Pick<CodeBuddyAccount, 'uid' | 'refreshToken' | 'enterpriseId' | 'profileRaw' | 'authRaw'>,
  options: HostOwnershipOptions = {}
): boolean {
  const uid = String(account?.uid || '').trim();
  const rt = String(account?.refreshToken || (account?.authRaw as any)?.refreshToken || '').trim();
  if (!uid || !rt) return false;

  let running = options.hostRunning;
  if (running === undefined) {
    const statePath = options.watcherStatePath ?? path.join(PATHS.CODEBUDDY_APPDATA_DIR, 'byok-watcher-state.json');
    const stRes = statePath ? readJsonFileSafe<{ pid?: number }>(statePath) : { status: 'missing' as const };
    const watcherAlive = stRes.status === 'ok' && isPidAlive(Number(stRes.data?.pid || 0));
    const inSupportedVscode = Boolean(getVscodeSafe()?.env?.appName) && isSupportedCodeBuddyHost();
    running = watcherAlive || inSupportedVscode;
  }
  if (!running) return false;

  const targetEnt = extractEnterpriseInfo(account).enterpriseId || '';
  const storageIdentity = readHostLoginIdentity(options.storageJsonPath ?? PATHS.CODEBUDDY_STORAGE_JSON);
  if (storageIdentity.uid) {
    return storageIdentity.uid === uid && storageIdentity.enterpriseId === targetEnt;
  }

  const snaps = collectHostTokenSnapshots(options);
  return snaps.some((s) => s.uid === uid && (s.enterpriseId || '').trim() === targetEnt && Boolean(s.refreshToken));
}

/** 将宿主最新令牌安全回写到号池（带单调性校验、企业租户隔离与拒签 RT 过滤） */
export async function syncHostTokensToStore(
  store: Pick<AccountStore, 'getAll' | 'upsert' | 'upsertBatch'>,
  options: HostTokenSyncOptions = {}
): Promise<number> {
  const snapshots = collectHostTokenSnapshots(options);
  if (snapshots.length === 0) return 0;

  const accounts = store.getAll();
  const updates: CodeBuddyAccount[] = [];

  for (const snap of snapshots) {
    if (snap.refreshToken && options.isRefreshTokenRejected?.(snap.refreshToken)) continue;
    const snapEnt = (snap.enterpriseId || '').trim();
    const matched = accounts.find((acc) => acc.uid === snap.uid && (extractEnterpriseInfo(acc).enterpriseId || '') === snapEnt);
    if (!matched) continue;
    if (!isIncomingTokenNewer(matched, snap)) continue;

    const nextAuthRaw = {
      ...(matched.authRaw && typeof matched.authRaw === 'object' ? matched.authRaw : {}),
      ...(snap.accessToken ? { accessToken: snap.accessToken } : {}),
      ...(snap.refreshToken ? { refreshToken: snap.refreshToken } : {}),
      ...(snap.expiresAt > 0 ? { expiresAt: snap.expiresAt } : {}),
      ...(snap.refreshExpiresAt ? { refreshExpiresAt: snap.refreshExpiresAt } : {}),
      ...(snap.refreshExpiresIn ? { refreshExpiresIn: snap.refreshExpiresIn } : {}),
      ...(snap.lastRefreshTime ? { lastRefreshTime: snap.lastRefreshTime } : {})
    };

    const updated: CodeBuddyAccount = {
      ...matched,
      ...(snap.accessToken ? { accessToken: snap.accessToken } : {}),
      ...(snap.refreshToken ? { refreshToken: snap.refreshToken } : {}),
      ...(snap.expiresAt > 0 ? { expiresAt: snap.expiresAt } : {}),
      authRaw: nextAuthRaw,
      status: matched.status === 'expired' ? 'idle' : matched.status
    };
    updates.push(updated);
  }

  if (updates.length === 0) return 0;
  if (typeof store.upsertBatch === 'function') await store.upsertBatch(updates);
  else for (const acc of updates) await store.upsert(acc);
  return updates.length;
}

/** 从宿主共享会话文件构造可导入账号对象（无 Cockpit 工具时的本地导入兜底） */
export function readHostSharedAccountForImport(
  targetUid?: string,
  options: HostTokenSyncOptions = {}
): CodeBuddyAccount | null {
  const snaps = collectHostTokenSnapshots(options);
  const picked = targetUid ? snaps.find((s) => s.uid === targetUid && s.accessToken) : snaps.find((s) => Boolean(s.accessToken));
  if (!picked) return null;
  const now = Date.now();
  const isIntl = picked.domain.includes('codebuddy.ai') || picked.domain.includes('workbuddy.ai');
  return {
    id: `${isIntl ? 'codebuddy_ai' : 'codebuddy_cn'}_${picked.uid.replace(/-/g, '')}`,
    uid: picked.uid,
    email: picked.email || picked.nickname || picked.uid,
    nickname: picked.nickname || picked.email || picked.uid,
    accessToken: picked.accessToken,
    refreshToken: picked.refreshToken,
    tokenType: 'Bearer',
    expiresAt: picked.expiresAt || (now + 7200 * 1000),
    domain: picked.domain,
    paymentType: resolveEnterprisePaymentType(picked.accountType, picked.enterpriseId),
    ...(picked.enterpriseId ? { enterpriseId: picked.enterpriseId } : {}),
    ...(picked.enterpriseName ? { enterpriseName: picked.enterpriseName } : {}),
    ...(picked.accountType ? { accountType: picked.accountType } : {}),
    status: 'idle',
    createdAt: now,
    lastUsed: now
  };
}

/** 监听宿主令牌落盘事件，实时把宿主刷新出的新 RT/AT 回写号池 */
export class HostTokenSyncWatcher {
  private watchers: fs.FSWatcher[] = [];
  private debounceTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(
    private store: AccountStore,
    private options: HostTokenSyncOptions = {},
    private onSynced?: (count: number) => void
  ) {}

  public start(): void {
    if (this.disposed) return;
    void this.runSync();
    const watchTargets: Array<{ dir: string; match: (name: string) => boolean }> = [];
    const syncPath = this.options.syncFilePath ?? PATHS.BYOK_TOKEN_SYNC_FILE;
    if (syncPath) {
      const syncBase = path.basename(syncPath).toLowerCase();
      watchTargets.push({ dir: path.dirname(syncPath), match: (n) => !n || n.toLowerCase() === syncBase });
    }
    const sharedDir = this.options.sharedAuthDir ?? PATHS.SHARED_AUTH_DIR;
    if (sharedDir) {
      watchTargets.push({ dir: sharedDir, match: (n) => !n || n.toLowerCase().endsWith('.info') });
    }
    for (const t of watchTargets) {
      try {
        if (!fs.existsSync(t.dir)) continue;
        const w = fs.watch(t.dir, (_evt, filename) => {
          if (t.match(String(filename || ''))) this.scheduleSync();
        });
        w.on('error', () => { /* ignore watcher noise */ });
        this.watchers.push(w);
      } catch { /* ignore watch failures */ }
    }
  }

  private scheduleSync(): void {
    if (this.disposed || this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.runSync();
    }, 350);
  }

  public async runSync(): Promise<number> {
    if (this.disposed) return 0;
    try {
      const count = await syncHostTokensToStore(this.store, this.options);
      if (count > 0 && !this.disposed) this.onSynced?.(count);
      return count;
    } catch { return 0; }
  }

  public dispose(): void {
    this.disposed = true;
    if (this.debounceTimer) { clearTimeout(this.debounceTimer); this.debounceTimer = null; }
    for (const w of this.watchers) { try { w.close(); } catch { /* ignore */ } }
    this.watchers = [];
  }
}
