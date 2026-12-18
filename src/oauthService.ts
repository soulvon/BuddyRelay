import { URL } from 'url';
import { API_ENDPOINTS, DEFAULT_HEADERS, getCodeBuddyBaseUrl } from './constants';
import { buildEnterpriseHeaders, resolveDomainHost, resolveEnterprisePaymentType } from './domain';
import { httpRequest } from './httpClient';
import { CodeBuddyAccount, AccountStore } from './accountStore';
import { t } from './i18n';

export { httpRequest } from './httpClient';

/** 官方登录轮询的"稍后再试"状态码：11217 等待扫码/确认，12151 等待账号资料就绪（5.0.0 起） */
const OAUTH_PENDING_CODES = new Set<number>([11217, 12151]);

export interface OAuthStateResult { state: string; authUrl: string; }
export interface OAuthTokenData {
  accessToken: string; refreshToken: string; tokenType: string; expiresIn: number;
  refreshExpiresIn?: number; domain?: string; scope?: string; sessionState?: string; [key: string]: any;
}
export interface OAuthAccountProfile {
  uid: string; nickname: string; phoneNumber?: string; email?: string; accountType?: string;
  type?: string; enterpriseId?: string; enterpriseName?: string; uin?: string; [key: string]: any;
}

/** CodeBuddy 官方 OAuth 认证服务（CN / Intl 动态路由） */
export class OAuthService {
  private baseUrl: string;

  constructor(baseUrl: string = API_ENDPOINTS.CODEBUDDY_CN_BASE) {
    this.baseUrl = this.normalizeBase(baseUrl);
  }

  private normalizeBase(domainOrBaseUrl: string): string {
    return (/^https?:\/\//i.test(domainOrBaseUrl) ? domainOrBaseUrl : getCodeBuddyBaseUrl(domainOrBaseUrl)).replace(/\/+$/, '');
  }

  private resolveBaseUrl(domainOrBaseUrl?: string): string {
    if (!domainOrBaseUrl) return this.baseUrl;
    if (/^https?:\/\//i.test(domainOrBaseUrl)) return domainOrBaseUrl.replace(/\/+$/, '');
    return this.baseUrl !== API_ENDPOINTS.CODEBUDDY_CN_BASE ? this.baseUrl : this.normalizeBase(domainOrBaseUrl);
  }

  public async createAuthState(platform: string = 'ide', domain?: string): Promise<OAuthStateResult> {
    const base = this.resolveBaseUrl(domain);
    const res = await httpRequest<{ code: number; msg: string; data?: { state: string; authUrl: string } }>(
      `${base}${API_ENDPOINTS.OAUTH_STATE}?platform=${encodeURIComponent(platform)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...DEFAULT_HEADERS.NO_AUTH_HEADERS }, body: {}, timeout: 10000, retries: 1 }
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

    while (Date.now() - startTime < timeout) {
      if (options?.abortSignal?.aborted) throw new Error(t('err.oauthPollAborted'));
      try {
        const res = await httpRequest<{ code: number; msg: string; data?: Record<string, any> }>(tokenUrl, {
          method: 'GET', headers: { ...DEFAULT_HEADERS.NO_AUTH_HEADERS }, timeout: 8000, retries: 0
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

  public async refreshAccessToken(refreshToken: string, domain?: string, enterpriseId?: string): Promise<OAuthTokenData> {
    const base = this.resolveBaseUrl(domain);
    const dom = resolveDomainHost(domain, base);
    const res = await httpRequest<{ code: number; msg: string; data?: Record<string, any> }>(
      `${base}${API_ENDPOINTS.OAUTH_REFRESH}`,
      {
        method: 'POST',
        headers: { 'X-Refresh-Token': refreshToken, 'X-Auth-Refresh-Source': 'plugin', 'X-Domain': dom, ...buildEnterpriseHeaders(enterpriseId), 'Content-Type': 'application/json' },
        body: {}, retries: 1
      }
    );
    if (res.status !== 200 || res.data?.code !== 0 || !res.data.data) throw new Error(t('err.oauthRefreshFailed', JSON.stringify(res.data)));
    const d = res.data.data;
    return {
      accessToken: d.accessToken || d.access_token, refreshToken: d.refreshToken || d.refresh_token || refreshToken,
      tokenType: d.tokenType || 'Bearer', expiresIn: d.expiresIn || 7200, domain: d.domain || dom, ...d
    };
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

    const now = Date.now();
    const idPrefix = resolvedDomain.includes('codebuddy.ai') || resolvedDomain.includes('workbuddy.ai') ? 'codebuddy_ai' : 'codebuddy_cn';
    const account: CodeBuddyAccount = {
      id: `${idPrefix}_${profile.uid.replace(/-/g, '')}`, uid: profile.uid,
      email: profile.email || profile.phoneNumber || profile.nickname, nickname: profile.nickname,
      accessToken: tokenData.accessToken, refreshToken: tokenData.refreshToken, tokenType: tokenData.tokenType || 'Bearer',
      expiresAt: now + (tokenData.expiresIn || 7200) * 1000, domain: resolvedDomain,
      paymentType: resolveEnterprisePaymentType(profile.accountType, profile.enterpriseId),
      ...(profile.enterpriseId ? { enterpriseId: profile.enterpriseId } : {}),
      ...(profile.enterpriseName ? { enterpriseName: profile.enterpriseName } : {}),
      ...(profile.accountType ? { accountType: profile.accountType } : {}),
      authRaw: tokenData, profileRaw: profile, status: 'idle', createdAt: now, lastUsed: now
    };
    await store.upsert(account);
    return account;
  }
}
