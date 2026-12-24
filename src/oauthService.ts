import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { URL } from 'url';
import { API_ENDPOINTS, DEFAULT_HEADERS, PATHS, getCodeBuddyAuthBaseUrl } from './constants';
import { atomicWriteJsonSync, readJsonFileSafe, withFileLockSync } from './atomicFile';
import { buildEnterpriseHeaders, extractEnterpriseInfo, resolveDomainHost, resolveEnterprisePaymentType } from './domain';
import { getVscodeSafe } from './host';
import { computeTokenFingerprint, syncHostTokensToStore } from './hostTokenSync';
import { httpRequest } from './httpClient';
import { CodeBuddyAccount, AccountStore } from './accountStore';
import { t } from './i18n';

export { httpRequest } from './httpClient';

/** 官方登录轮询的"稍后再试"状态码：11217 等待扫码/确认，12151 等待账号资料就绪（5.0.0 起） */
const OAUTH_PENDING_CODES = new Set<number>([11217, 12151]);
const REFRESH_LOCK_TIMEOUT_MS = 12_000;
const REFRESH_LOCK_STALE_MS = 30_000;
const MAX_REJECTED_RT_ENTRIES = 128;

export function isAuthRefreshPermanentRejection(err: any): boolean {
  const status = Number(err?.httpStatus || 0);
  if (status === 401 || status === 403) return true;
  if (err?.code === 'OAUTH_REFRESH_REJECTED') {
    return status !== 429 && (status < 500 || status >= 600);
  }
  const msg = String(err?.message || '');
  return /\b(401|403|12153|invalid_grant|unauthorized|refresh.?token.*(invalid|expired|revoked))\b/i.test(msg);
}

async function withAsyncFileLock<T>(lockPath: string, fn: () => Promise<T>, timeoutMs: number = REFRESH_LOCK_TIMEOUT_MS): Promise<T> {
  const dir = path.dirname(lockPath);
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (!acquired) {
    let fd: number | null = null;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now(), token }), 0, 'utf8');
      acquired = true;
    } catch (err: any) {
      if (err?.code === 'EEXIST') {
        try {
          const st = fs.statSync(lockPath);
          let holderPid = 0;
          try { holderPid = Number(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid || 0); } catch { /* ignore */ }
          let alive = false;
          if (holderPid > 0) {
            try { process.kill(holderPid, 0); alive = true; } catch (pe: any) { alive = pe?.code === 'EPERM'; }
          }
          if (Date.now() - st.mtimeMs > REFRESH_LOCK_STALE_MS || (holderPid > 0 && !alive)) {
            try { fs.unlinkSync(lockPath); continue; } catch { /* ignore */ }
          }
        } catch (se: any) {
          if (se?.code === 'ENOENT') continue;
        }
      } else if (!['EPERM', 'EBUSY', 'EACCES'].includes(String(err?.code || ''))) {
        throw err;
      }
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, 80));
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    }
  }

  try {
    return await fn();
  } finally {
    if (acquired) {
      try {
        const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (cur?.token === token) fs.unlinkSync(lockPath);
      } catch { /* ignore */ }
    }
  }
}

export interface OAuthStateResult { state: string; authUrl: string; }
export interface DeviceTokenRequest { kind: 'auth-token' | 'refresh'; state?: string; enterpriseId?: string; }
export type DeviceTokenHeaderProvider = (req: DeviceTokenRequest) => Promise<Record<string, string>>;
export interface OAuthTokenData {
  accessToken: string; refreshToken: string; tokenType: string; expiresIn: number;
  refreshExpiresIn?: number; domain?: string; scope?: string; sessionState?: string; [key: string]: any;
}
export interface OAuthAccountProfile {
  uid: string; nickname: string; phoneNumber?: string; email?: string; accountType?: string;
  type?: string; enterpriseId?: string; enterpriseName?: string; uin?: string; [key: string]: any;
}

const DEVICE_TOKEN_CMD = 'codebuddy.internal.deviceToken.getHeaders';
// 对齐 CodeBuddy CN 5.1.0 deviceTokenBridge.js (tqe=22500, TuringShieldServiceImpl totalTimeout=22s)
const DEVICE_TOKEN_TIMEOUT_MS = 22_500;
const DEVICE_TOKEN_CACHE_TTL_MS = 25_000;
const INVALID_MAC_ADDRESSES = new Set(['00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff', 'ac:de:48:00:11:22']);
let cachedHostProductMeta: { appRoot: string; product?: string; version?: string } | null = null;
let cachedMacDeviceId: string | null | undefined;

function sanitizeAsciiHeader(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || !/^[\x20-\x7E]+$/.test(trimmed)) return undefined;
  return trimmed.slice(0, maxLen);
}

/** 读取宿主 product.json 里的 applicationName 与 genieVersion（对齐 5.1.0 AuthApiClient clientIdentityHeaders） */
function readHostProductMeta(): { product?: string; version?: string } {
  const vs = getVscodeSafe();
  const appRoot = typeof vs?.env?.appRoot === 'string' ? vs.env.appRoot.trim() : '';
  if (!appRoot) return {};
  if (cachedHostProductMeta && cachedHostProductMeta.appRoot === appRoot) return cachedHostProductMeta;
  const meta: { appRoot: string; product?: string; version?: string } = { appRoot };
  try {
    const prodPath = path.join(appRoot, 'product.json');
    if (fs.existsSync(prodPath)) {
      const parsed = JSON.parse(fs.readFileSync(prodPath, 'utf8'));
      meta.product = sanitizeAsciiHeader(parsed?.applicationName, 128);
      meta.version = sanitizeAsciiHeader(parsed?.genieVersion || parsed?.version, 64);
    }
  } catch { /* ignore unreadable product.json */ }
  cachedHostProductMeta = meta;
  return meta;
}

/** 对齐 CodeBuddy CN 5.1.0 out-build/vs/base/node/id.js LN()：sha256(首个有效网卡 MAC) */
function computeMacDeviceId(): string | null {
  if (cachedMacDeviceId !== undefined) return cachedMacDeviceId;
  try {
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      const list = ifaces[name];
      if (!list) continue;
      for (const info of list) {
        const rawMac = String(info?.mac || '').trim();
        if (!rawMac) continue;
        const norm = rawMac.replace(/-/g, ':').toLowerCase();
        if (!INVALID_MAC_ADDRESSES.has(norm)) {
          cachedMacDeviceId = crypto.createHash('sha256').update(rawMac, 'utf8').digest('hex');
          return cachedMacDeviceId;
        }
      }
    }
  } catch { /* ignore networkInterfaces errors */ }
  cachedMacDeviceId = null;
  return null;
}

function encodeDeviceName(rawHost: string): string | undefined {
  const clean = rawHost.replace(/\.local$/i, '').trim();
  if (!clean) return undefined;
  let out = '';
  let bytes = 0;
  for (const ch of Array.from(clean).slice(0, 64)) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (bytes + len > 128) break;
    out += ch;
    bytes += len;
  }
  return out ? encodeURIComponent(out) : undefined;
}

/** 构造与 CodeBuddy 5.1.0 deviceReportHeaders.js + id.js 同口径的设备身份头 */
export function collectDeviceReportHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const plat = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform;
  headers['X-Client-Platform'] = plat;
  const vs = getVscodeSafe();
  const prodMeta = readHostProductMeta();
  const appName = prodMeta.product || sanitizeAsciiHeader(vs?.env?.appName, 128);
  const appVer = prodMeta.version || sanitizeAsciiHeader(vs?.version, 64);
  if (appVer) headers['X-Client-Version'] = appVer;
  if (appName) headers['X-Client-Product'] = appName;

  const rawMachine = sanitizeAsciiHeader(vs?.env?.machineId, 128);
  const deviceId = computeMacDeviceId()
    || ((rawMachine && rawMachine !== 'someValue.machineId')
      ? rawMachine
      : crypto.createHash('sha256').update(`${os.hostname()}|${process.platform}|${os.arch()}`).digest('hex'));
  headers['X-Device-Id'] = deviceId;
  headers['X-Channel-Device-Id'] = deviceId;

  const encodedHost = encodeDeviceName(String(os.hostname() || ''));
  if (encodedHost) headers['X-Device-Name'] = encodedHost;
  return headers;
}

/** 过滤图灵盾返回的设备令牌头，仅透传白名单 ASCII 安全键 */
export function sanitizeDeviceTokenHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const out: Record<string, string> = {};
  const tok = sanitizeAsciiHeader(rec['X-Device-Token'], 4096);
  if (tok) out['X-Device-Token'] = tok;
  const err = sanitizeAsciiHeader(rec['X-Device-Token-Error'], 64);
  if (err) out['X-Device-Token-Error'] = err;
  return out;
}

/** 复用 CodeBuddy 5.1.0 内置图灵盾命令获取 X-Device-Token 头（旧版/离线环境静默降级 {}） */
export async function fetchHostDeviceTokenHeaders(
  req: DeviceTokenRequest,
  timeoutMs: number = DEVICE_TOKEN_TIMEOUT_MS,
  abortSignal?: AbortSignal
): Promise<Record<string, string>> {
  if (abortSignal?.aborted) return {};
  const execCmd = getVscodeSafe()?.commands?.executeCommand;
  if (typeof execCmd !== 'function') return {};
  let timer: NodeJS.Timeout | null = null;
  let onAbort: (() => void) | null = null;
  try {
    const payload = req.kind === 'auth-token'
      ? { kind: 'auth-token', ...(req.state ? { state: req.state } : {}) }
      : { kind: 'refresh', ...(req.enterpriseId ? { enterpriseId: req.enterpriseId } : {}) };
    const result = await Promise.race([
      Promise.resolve(execCmd(DEVICE_TOKEN_CMD, payload)),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
        if (abortSignal) {
          onAbort = () => resolve(undefined);
          abortSignal.addEventListener('abort', onAbort, { once: true });
        }
      })
    ]);
    return sanitizeDeviceTokenHeaders(result);
  } catch {
    return {};
  } finally {
    if (timer) clearTimeout(timer);
    if (abortSignal && onAbort) abortSignal.removeEventListener('abort', onAbort);
  }
}

export type TokenRefreshedCallback = (account: CodeBuddyAccount) => Promise<void> | void;

/** CodeBuddy 官方 OAuth 认证服务（CN 走 copilot.tencent.com / Intl 动态路由 + 5.1.0 图灵盾设备令牌桥接 + 一次性 RT 跨窗互斥锁与拒签黑名单） */
export class OAuthService {
  private baseUrl: string;
  private isDefaultAuthBase: boolean;
  private rejectedFingerprints = new Set<string>();
  private inProcessLocks = new Map<string, Promise<unknown>>();
  private rejectedStorePath: string;
  private deviceTokenProvider: DeviceTokenHeaderProvider;
  private onTokenRefreshed?: TokenRefreshedCallback;

  constructor(
    baseUrl: string = API_ENDPOINTS.COPILOT_TENCENT_BASE,
    options?: {
      rejectedStorePath?: string;
      deviceTokenProvider?: DeviceTokenHeaderProvider;
      onTokenRefreshed?: TokenRefreshedCallback;
    }
  ) {
    const norm = this.normalizeBase(baseUrl);
    this.isDefaultAuthBase = norm === API_ENDPOINTS.COPILOT_TENCENT_BASE || norm === API_ENDPOINTS.CODEBUDDY_CN_BASE;
    this.baseUrl = this.isDefaultAuthBase ? API_ENDPOINTS.COPILOT_TENCENT_BASE : norm;
    this.rejectedStorePath = options?.rejectedStorePath || path.join(PATHS.RELAY_DIR, 'rejected-rt.json');
    this.deviceTokenProvider = options?.deviceTokenProvider || fetchHostDeviceTokenHeaders;
    this.onTokenRefreshed = options?.onTokenRefreshed;
  }

  public setOnTokenRefreshed(cb?: TokenRefreshedCallback): void {
    this.onTokenRefreshed = cb;
  }

  private async resolveDeviceTokenHeaders(req: DeviceTokenRequest, abortSignal?: AbortSignal): Promise<Record<string, string>> {
    try {
      const fn = this.deviceTokenProvider as (r: DeviceTokenRequest, timeoutMs?: number, signal?: AbortSignal) => Promise<Record<string, string>>;
      return sanitizeDeviceTokenHeaders(await fn(req, DEVICE_TOKEN_TIMEOUT_MS, abortSignal));
    } catch {
      return {};
    }
  }

  private readSharedRejectedJtis(): Set<string> {
    const out = new Set<string>();
    const res = readJsonFileSafe<{ entries?: Array<{ fp?: string; at?: number }> }>(this.rejectedStorePath);
    if (res.status === 'ok' && Array.isArray(res.data?.entries)) {
      for (const e of res.data.entries) if (typeof e?.fp === 'string' && e.fp.startsWith('jti:')) out.add(e.fp);
    }
    return out;
  }

  public isRefreshTokenRejected(refreshToken?: string): boolean {
    const fp = computeTokenFingerprint(refreshToken);
    if (!fp) return false;
    if (this.rejectedFingerprints.has(fp)) return true;
    if (fp.startsWith('jti:') && this.readSharedRejectedJtis().has(fp)) {
      this.rejectedFingerprints.add(fp);
      return true;
    }
    return false;
  }

  public markRefreshTokenRejected(refreshToken?: string): void {
    const fp = computeTokenFingerprint(refreshToken);
    if (!fp) return;
    this.rejectedFingerprints.add(fp);
    if (!fp.startsWith('jti:')) return;
    try {
      withFileLockSync(this.rejectedStorePath, () => {
        const res = readJsonFileSafe<{ entries?: Array<{ fp: string; at: number }> }>(this.rejectedStorePath);
        const list = (res.status === 'ok' && Array.isArray(res.data?.entries)) ? res.data.entries.filter((e) => e && typeof e.fp === 'string') : [];
        if (!list.some((e) => e.fp === fp)) list.push({ fp, at: Date.now() });
        atomicWriteJsonSync(this.rejectedStorePath, { version: 1, entries: list.slice(-MAX_REJECTED_RT_ENTRIES) }, 0, false);
      });
    } catch { /* 持久化失败不阻断主流程 */ }
  }

  private normalizeBase(domainOrBaseUrl: string): string {
    return (/^https?:\/\//i.test(domainOrBaseUrl) ? domainOrBaseUrl : getCodeBuddyAuthBaseUrl(domainOrBaseUrl)).replace(/\/+$/, '');
  }

  private resolveBaseUrl(domainOrBaseUrl?: string): string {
    if (!this.isDefaultAuthBase) return this.baseUrl;
    if (!domainOrBaseUrl) return this.baseUrl;
    if (/^https?:\/\//i.test(domainOrBaseUrl)) {
      const clean = domainOrBaseUrl.replace(/\/+$/, '');
      return clean.toLowerCase() === API_ENDPOINTS.CODEBUDDY_CN_BASE ? API_ENDPOINTS.COPILOT_TENCENT_BASE : clean;
    }
    return this.normalizeBase(domainOrBaseUrl);
  }

  public async createAuthState(platform: string = 'ide', domain?: string): Promise<OAuthStateResult> {
    const base = this.resolveBaseUrl(domain);
    const res = await httpRequest<{ code: number; msg: string; data?: { state: string; authUrl: string } }>(
      `${base}${API_ENDPOINTS.OAUTH_STATE}?platform=${encodeURIComponent(platform)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...DEFAULT_HEADERS.NO_AUTH_HEADERS, ...collectDeviceReportHeaders() },
        body: {}, timeout: 10000, retries: 1
      }
    );
    if (res.status !== 200 || res.data?.code !== 0 || !res.data.data?.state) throw new Error(t('err.oauthStateFailed', JSON.stringify(res.data)));
    return { state: res.data.data.state, authUrl: res.data.data.authUrl };
  }

  public async pollToken(
    state: string,
    options?: { timeoutMs?: number; intervalMs?: number; abortSignal?: AbortSignal; domain?: string }
  ): Promise<OAuthTokenData> {
    const timeout = options?.timeoutMs ?? 120000;
    const interval = options?.intervalMs ?? 1500;
    const startTime = Date.now();
    const base = this.resolveBaseUrl(options?.domain);
    const tokenUrl = `${base}${API_ENDPOINTS.OAUTH_TOKEN}?state=${encodeURIComponent(state)}`;
    const deviceReport = collectDeviceReportHeaders();
    let cachedDeviceToken: { at: number; headers: Record<string, string> } | null = null;

    while (Date.now() - startTime < timeout) {
      if (options?.abortSignal?.aborted) throw new Error(t('err.oauthPollAborted'));
      try {
        // 仅缓存真正拿到的有效 X-Device-Token；冷启动预热期拿不到（空对象）绝不缓存 25s，下轮继续重试拉取
        let dtHeaders: Record<string, string>;
        if (cachedDeviceToken && Date.now() - cachedDeviceToken.at < DEVICE_TOKEN_CACHE_TTL_MS) {
          dtHeaders = cachedDeviceToken.headers;
        } else {
          dtHeaders = await this.resolveDeviceTokenHeaders({ kind: 'auth-token', state }, options?.abortSignal);
          if (dtHeaders['X-Device-Token']) cachedDeviceToken = { at: Date.now(), headers: dtHeaders };
        }
        const res = await httpRequest<{ code: number; msg: string; data?: Record<string, any> }>(tokenUrl, {
          method: 'GET',
          headers: { ...DEFAULT_HEADERS.NO_AUTH_HEADERS, ...deviceReport, ...dtHeaders },
          timeout: 8000, retries: 0
        });
        if (res.status === 200 && res.data?.code === 0 && res.data.data) {
          const d = res.data.data;
          return {
            accessToken: d.accessToken || d.access_token, refreshToken: d.refreshToken || d.refresh_token,
            tokenType: d.tokenType || d.token_type || 'Bearer', expiresIn: d.expiresIn || d.expires_in || 7200,
            refreshExpiresIn: d.refreshExpiresIn || d.refresh_expires_in, domain: d.domain || new URL(base).hostname,
            scope: d.scope, sessionState: d.sessionState, ...d
          };
        }
        if (res.data && res.data.code !== 0 && !OAUTH_PENDING_CODES.has(res.data.code)) {
          const e: any = new Error(t('err.oauthAbnormal', res.data.code, res.data.msg));
          e.code = 'OAUTH_AUTH_ABNORMAL';
          throw e;
        }
      } catch (err: any) {
        if (err?.code === 'OAUTH_AUTH_ABNORMAL') throw err;
      }
      await new Promise((r) => setTimeout(r, interval));
    }
    throw new Error(t('err.oauthLoginTimeout', timeout / 1000));
  }

  public async fetchAccountProfile(
    state: string,
    accessToken: string,
    domain?: string,
    options?: { timeoutMs?: number; intervalMs?: number; abortSignal?: AbortSignal }
  ): Promise<OAuthAccountProfile> {
    const base = this.resolveBaseUrl(domain);
    const timeout = options?.timeoutMs ?? 60000;
    const interval = options?.intervalMs ?? 1000;
    const startTime = Date.now();
    const accountUrl = `${base}${API_ENDPOINTS.OAUTH_ACCOUNT}?state=${encodeURIComponent(state)}`;
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      'X-Domain': resolveDomainHost(domain, base),
      'X-No-User-Id': 'true', 'X-No-Enterprise-Id': 'true', 'X-No-Department-Info': 'true'
    };
    let lastError = '';
    while (Date.now() - startTime < timeout) {
      if (options?.abortSignal?.aborted) throw new Error(t('err.oauthPollAborted'));
      try {
        const res = await httpRequest<{ code: number; msg: string; data?: Record<string, any> }>(accountUrl, {
          method: 'GET', headers, timeout: 8000, retries: 0
        });
        if (res.status === 200 && res.data?.code === 0 && res.data.data) return this.buildAccountProfile(res.data.data);
        if (res.data && OAUTH_PENDING_CODES.has(res.data.code)) {
          lastError = JSON.stringify(res.data);
        } else {
          const e: any = new Error(t('err.oauthProfileFailed', JSON.stringify(res.data)));
          e.code = 'OAUTH_PROFILE_ABNORMAL';
          throw e;
        }
      } catch (err: any) {
        if (err?.code === 'OAUTH_PROFILE_ABNORMAL') throw err;
        lastError = err?.message || String(err);
      }
      await new Promise((r) => setTimeout(r, interval));
    }
    throw new Error(t('err.oauthProfileFailed', lastError || `timeout ${timeout / 1000}s`));
  }

  private buildAccountProfile(p: Record<string, any>): OAuthAccountProfile {
    const rawEid = p.enterpriseId || p.enterprise_id;
    const rawEname = p.enterpriseName || p.enterprise_name;
    return {
      uid: p.uid || p.oneidAccountId || '', nickname: p.nickname || p.phoneNumber || t('oauth.defaultNickname'),
      phoneNumber: p.phoneNumber, email: p.phoneNumber || p.nickname || p.uid, accountType: p.type || p.accountType || 'personal',
      enterpriseId: typeof rawEid === 'string' ? rawEid.trim() || undefined : undefined,
      enterpriseName: typeof rawEname === 'string' ? rawEname.trim() || undefined : undefined,
      uin: p.uin, ...p
    };
  }

  /** 拉取当前账号在官方网关可见的 accounts 列表（对齐原生 createSession 与 Cockpit Tools login_snapshot，失败降级空数组） */
  public async fetchAccountsList(
    accessToken: string, domain?: string, enterpriseId?: string
  ): Promise<Array<Record<string, any>>> {
    if (!accessToken || !accessToken.trim()) return [];
    const base = this.resolveBaseUrl(domain);
    const dom = resolveDomainHost(domain, base);
    try {
      const res = await httpRequest<{ code?: number; data?: { accounts?: Array<Record<string, any>> } }>(
        `${base}${API_ENDPOINTS.OAUTH_ACCOUNTS}`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${accessToken}`, 'X-Domain': dom, ...buildEnterpriseHeaders(enterpriseId) },
          timeout: 5000, retries: 0
        }
      );
      const list = res.status === 200 && (res.data?.code === 0 || res.data?.code === undefined) ? res.data?.data?.accounts : null;
      return Array.isArray(list) ? list.filter((item) => item && item.pluginEnabled !== false) : [];
    } catch {
      return [];
    }
  }

  public async verifyAccessToken(
    accessToken: string, domain?: string, enterpriseId?: string
  ): Promise<'valid' | 'unauthorized' | 'transient_error'> {
    if (!accessToken || !accessToken.trim()) return 'unauthorized';
    const base = this.resolveBaseUrl(domain);
    const dom = resolveDomainHost(domain, base);
    try {
      const res = await httpRequest<{ code?: number }>(
        `${base}${API_ENDPOINTS.OAUTH_ACCOUNTS}`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${accessToken}`, 'X-Domain': dom, ...buildEnterpriseHeaders(enterpriseId) },
          timeout: 3500, retries: 0
        }
      );
      if (res.status === 401 || res.data?.code === 401 || res.data?.code === 10002) return 'unauthorized';
      if (res.status === 200 && (res.data?.code === 0 || res.data?.code === undefined)) return 'valid';
      return 'transient_error';
    } catch {
      return 'transient_error';
    }
  }

  public async refreshAccessToken(refreshToken: string, domain?: string, enterpriseId?: string): Promise<OAuthTokenData> {
    if (this.isRefreshTokenRejected(refreshToken)) {
      const err: any = new Error(t('err.oauthRefreshFailed', '{"code":12153,"msg":"refresh token already rejected"}'));
      err.code = 'OAUTH_REFRESH_REJECTED';
      err.httpStatus = 401;
      err.apiCode = 12153;
      err.alreadyRejected = true;
      throw err;
    }
    const base = this.resolveBaseUrl(domain);
    const dom = resolveDomainHost(domain, base);
    const deviceTokenHeaders = await this.resolveDeviceTokenHeaders({ kind: 'refresh', enterpriseId });
    // 一次性轮换 RT 严禁 retries > 0：若首次服务端已消费并轮换，重试重放旧 RT 会直接触发 Keycloak Reuse Detection 吊销整条会话家族
    const res = await httpRequest<{ code: number; msg: string; data?: Record<string, any> }>(
      `${base}${API_ENDPOINTS.OAUTH_REFRESH}`,
      {
        method: 'POST',
        headers: {
          'X-Refresh-Token': refreshToken, 'X-Auth-Refresh-Source': 'ide-main', 'X-Domain': dom,
          ...buildEnterpriseHeaders(enterpriseId), ...collectDeviceReportHeaders(), ...deviceTokenHeaders,
          'Content-Type': 'application/json'
        },
        body: {}, retries: 0
      }
    );
    if (res.status !== 200 || res.data?.code !== 0 || !res.data.data) {
      const err: any = new Error(t('err.oauthRefreshFailed', JSON.stringify(res.data)));
      err.code = 'OAUTH_REFRESH_REJECTED';
      err.httpStatus = res.status;
      err.apiCode = res.data?.code;
      if (isAuthRefreshPermanentRejection(err)) this.markRefreshTokenRejected(refreshToken);
      throw err;
    }
    const d = res.data.data;
    return {
      accessToken: d.accessToken || d.access_token, refreshToken: d.refreshToken || d.refresh_token || refreshToken,
      tokenType: d.tokenType || 'Bearer', expiresIn: d.expiresIn || 7200, domain: d.domain || dom, ...d
    };
  }

  /** 跨进程互斥 + 宿主双向同步优先 + 拒签黑名单保护的安全续期（防止多窗口并发消耗一次性 RT） */
  public async refreshAccountWithLock(
    account: CodeBuddyAccount,
    store?: AccountStore,
    options?: { domain?: string; enterpriseId?: string; minFreshMs?: number; skipHostSync?: boolean }
  ): Promise<OAuthTokenData> {
    const uid = String(account.uid || account.id || 'unknown');
    const entId = options?.enterpriseId !== undefined ? options.enterpriseId : (extractEnterpriseInfo(account).enterpriseId || undefined);
    const lockKey = `${uid}:${entId || 'personal'}`;
    const prevLock = this.inProcessLocks.get(lockKey) || Promise.resolve();
    const minFreshMs = options?.minFreshMs ?? 10 * 60_000;

    const task = prevLock.then(() => {}, () => {}).then(async () => {
      const safeKey = lockKey.replace(/[^A-Za-z0-9_.-]/g, '_');
      const lockPath = path.join(PATHS.RELAY_DIR, 'locks', `refresh-${safeKey}.lock`);
      return withAsyncFileLock(lockPath, async () => {
        const prevAccess = account.accessToken || '';
        const prevRefresh = account.refreshToken || (account.authRaw as any)?.refreshToken || '';
        if (store && !options?.skipHostSync) {
          await syncHostTokensToStore(store, { isRefreshTokenRejected: (rt) => this.isRefreshTokenRejected(rt) }).catch(() => {});
        }
        const latest = store ? (store.get(account.id) || store.get(account.uid)) : undefined;
        if (latest) {
          const tokenChanged = Boolean(
            (latest.accessToken && latest.accessToken !== prevAccess) ||
            (latest.refreshToken && latest.refreshToken !== prevRefresh)
          );
          if (tokenChanged && latest.accessToken && latest.expiresAt && latest.expiresAt > Date.now() + minFreshMs && latest.status !== 'expired') {
            account.accessToken = latest.accessToken;
            if (latest.refreshToken) account.refreshToken = latest.refreshToken;
            account.expiresAt = latest.expiresAt;
            if (account.status === 'expired') account.status = latest.status;
            return {
              accessToken: latest.accessToken,
              refreshToken: latest.refreshToken,
              tokenType: latest.tokenType || 'Bearer',
              expiresIn: Math.max(60, Math.floor((latest.expiresAt - Date.now()) / 1000)),
              domain: latest.domain
            };
          }
        }
        const effectiveRt = (latest?.refreshToken || prevRefresh || '').trim();
        if (!effectiveRt) {
          const e: any = new Error(t('err.oauthRefreshFailed', 'missing refreshToken'));
          e.code = 'OAUTH_REFRESH_REJECTED';
          e.httpStatus = 401;
          throw e;
        }
        const refreshed = await this.refreshAccessToken(effectiveRt, options?.domain ?? account.domain, entId);
        const nowRef = Date.now();
        account.accessToken = refreshed.accessToken;
        if (refreshed.refreshToken) account.refreshToken = refreshed.refreshToken;
        const nextExpAt = Number(refreshed.expiresAt || 0) > 0
          ? (Number(refreshed.expiresAt) < 10_000_000_000 ? Number(refreshed.expiresAt) * 1000 : Number(refreshed.expiresAt))
          : nowRef + (refreshed.expiresIn || 7200) * 1000;
        account.expiresAt = nextExpAt;
        const nextRefreshExpAt = Number(refreshed.refreshExpiresAt || 0) > 0
          ? (Number(refreshed.refreshExpiresAt) < 10_000_000_000 ? Number(refreshed.refreshExpiresAt) * 1000 : Number(refreshed.refreshExpiresAt))
          : (Number(refreshed.refreshExpiresIn || 0) > 0 ? nowRef + Number(refreshed.refreshExpiresIn) * 1000 : 0);
        account.authRaw = {
          ...(account.authRaw && typeof account.authRaw === 'object' ? account.authRaw : {}),
          accessToken: account.accessToken,
          ...(account.refreshToken ? { refreshToken: account.refreshToken } : {}),
          expiresAt: account.expiresAt,
          ...(refreshed.expiresIn ? { expiresIn: refreshed.expiresIn } : {}),
          ...(nextRefreshExpAt > 0 ? { refreshExpiresAt: nextRefreshExpAt } : {}),
          ...(refreshed.refreshExpiresIn ? { refreshExpiresIn: refreshed.refreshExpiresIn } : {}),
          lastRefreshTime: nowRef
        };
        if (account.status === 'expired') account.status = 'idle';
        if (store) await store.upsert(account);
        if (this.onTokenRefreshed) {
          try { await this.onTokenRefreshed(account); } catch { /* 同步回调异常不阻断主刷新 */ }
        }
        return refreshed;
      });
    });

    const settled = task.then(() => undefined, () => undefined);
    this.inProcessLocks.set(lockKey, settled);
    try {
      return await task;
    } finally {
      if (this.inProcessLocks.get(lockKey) === settled) this.inProcessLocks.delete(lockKey);
    }
  }

  public async loginAndSave(
    store: AccountStore,
    options?: { platform?: string; domain?: string; onAuthUrl?: (url: string, state: string) => void; timeoutMs?: number; abortSignal?: AbortSignal }
  ): Promise<CodeBuddyAccount> {
    const base = this.resolveBaseUrl(options?.domain);
    const { state, authUrl } = await this.createAuthState(options?.platform || 'ide', options?.domain);
    options?.onAuthUrl?.(authUrl, state);
    const tokenData = await this.pollToken(state, { timeoutMs: options?.timeoutMs, abortSignal: options?.abortSignal, domain: options?.domain });
    const resolvedDomain = tokenData.domain || resolveDomainHost(options?.domain, base);
    const profile = await this.fetchAccountProfile(state, tokenData.accessToken, resolvedDomain, { abortSignal: options?.abortSignal });
    const accountsList = await this.fetchAccountsList(tokenData.accessToken, resolvedDomain, profile.enterpriseId);

    const now = Date.now();
    const expiresAt = Number(tokenData.expiresAt || 0) > 0
      ? (Number(tokenData.expiresAt) < 10_000_000_000 ? Number(tokenData.expiresAt) * 1000 : Number(tokenData.expiresAt))
      : now + (tokenData.expiresIn || 7200) * 1000;
    const refreshExpiresAt = Number(tokenData.refreshExpiresAt || 0) > 0
      ? (Number(tokenData.refreshExpiresAt) < 10_000_000_000 ? Number(tokenData.refreshExpiresAt) * 1000 : Number(tokenData.refreshExpiresAt))
      : (Number(tokenData.refreshExpiresIn || 0) > 0 ? now + Number(tokenData.refreshExpiresIn) * 1000 : 0);
    const enrichedAuthRaw = {
      ...tokenData,
      expiresAt,
      ...(refreshExpiresAt > 0 ? { refreshExpiresAt } : {}),
      lastRefreshTime: now,
      ...(accountsList.length > 0 ? { accounts: accountsList } : {})
    };
    const idPrefix = resolvedDomain.includes('codebuddy.ai') || resolvedDomain.includes('workbuddy.ai') ? 'codebuddy_ai' : 'codebuddy_cn';
    const account: CodeBuddyAccount = {
      id: `${idPrefix}_${profile.uid.replace(/-/g, '')}`, uid: profile.uid,
      email: profile.email || profile.phoneNumber || profile.nickname, nickname: profile.nickname,
      accessToken: tokenData.accessToken, refreshToken: tokenData.refreshToken, tokenType: tokenData.tokenType || 'Bearer',
      expiresAt, domain: resolvedDomain,
      paymentType: resolveEnterprisePaymentType(profile.accountType, profile.enterpriseId),
      ...(profile.enterpriseId ? { enterpriseId: profile.enterpriseId } : {}),
      ...(profile.enterpriseName ? { enterpriseName: profile.enterpriseName } : {}),
      ...(profile.accountType ? { accountType: profile.accountType } : {}),
      authRaw: enrichedAuthRaw, profileRaw: profile, status: 'idle', createdAt: now, lastUsed: now
    };
    await store.upsert(account);
    return account;
  }
}
