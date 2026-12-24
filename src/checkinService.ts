import { API_ENDPOINTS, getCodeBuddyBaseUrl } from './constants';
import { httpRequest } from './httpClient';
import { CodeBuddyAccount, AccountStore } from './accountStore';
import { HostOwnershipOptions, isHostOwnedActiveAccount, syncHostTokensToStore } from './hostTokenSync';
import { OAuthService, isAuthRefreshPermanentRejection } from './oauthService';
import { t } from './i18n';
import {
  buildAuthHeaders,
  EnterpriseIdentity,
  extractEnterpriseInfo,
  isCnAccount,
  isEnterpriseAccount,
  isUnauthorizedResponse,
  mapWithConcurrency
} from './domain';
import {
  buildEmptyPersonalQuota,
  DetailedQuotaResult,
  parseEnterpriseQuotaPayload,
  parseLegacyUserResourceAccounts,
  parseUserResourceSummary,
  QuotaLabels
} from './quotaParser';

export type { DetailedQuotaResult } from './quotaParser';

export const todayCN = (): string => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
export const isTodayCheckedIn = (acc: { todayCheckedIn?: boolean; lastCheckinDate?: string }): boolean =>
  Boolean(acc.todayCheckedIn) && acc.lastCheckinDate === todayCN();

function isExplicitPersonalAccount(account: CodeBuddyAccount): boolean {
  if (extractEnterpriseInfo(account).enterpriseId) return false;
  const t1 = String(account.accountType || '').trim().toLowerCase();
  const t2 = String(account.profileRaw?.type || account.profileRaw?.accountType || '').trim().toLowerCase();
  return t1 === 'personal' || t2 === 'personal';
}

export interface CheckinStatusResult {
  active: boolean; todayCheckedIn: boolean; streakDays: number; dailyCredit: number;
  todayCredit: number; totalCredits: number; lastCheckinDate?: string; themeName?: string; raw?: any;
}
export interface CheckinExecutionResult {
  accountId: string; email: string; uid: string; success: boolean; alreadyCheckedIn: boolean;
  creditAwarded: number; streakDays: number; message: string; error?: string; raw?: any;
}
export interface BatchCheckinReport {
  total: number; successCount: number; alreadyCheckedInCount: number; failedCount: number;
  totalCreditsAwarded: number; results: CheckinExecutionResult[];
}
export interface BatchSyncReport { total: number; synced: number; skipped: number; failed: number; errors: string[]; }
export interface TryRefreshOptions {
  reason?: 'pre_expiry' | 'unauthorized';
  forceRefresh?: boolean;
  hostOwnershipOptions?: HostOwnershipOptions;
}
interface QuotaQueryOutcome { quota: DetailedQuotaResult | null; unauthorized: boolean; error?: string; }

const DEFAULT_BATCH_SYNC_CONCURRENCY = 6;

const baseExecResult = (acc: CodeBuddyAccount, overrides: Partial<CheckinExecutionResult> = {}): CheckinExecutionResult => ({
  accountId: acc.id, email: acc.email, uid: acc.uid, success: false, alreadyCheckedIn: false,
  creditAwarded: 0, streakDays: acc.checkinStreak || 0, message: '', ...overrides
});

/** CodeBuddy 每日签到与配额对账服务（支持有界并发批量刷新 + 批处理单次落盘） */
export class CheckinService {
  private baseUrl: string;
  private oauthService?: OAuthService;

  constructor(baseUrl: string = API_ENDPOINTS.CODEBUDDY_CN_BASE, oauthService?: OAuthService) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.oauthService = oauthService;
  }

  private getOAuthService(): OAuthService {
    if (!this.oauthService) {
      this.oauthService = new OAuthService(this.baseUrl !== API_ENDPOINTS.CODEBUDDY_CN_BASE ? this.baseUrl : undefined);
    }
    return this.oauthService;
  }

  private resolveEndpointBase(domain?: string): string {
    return this.baseUrl !== API_ENDPOINTS.CODEBUDDY_CN_BASE ? this.baseUrl : getCodeBuddyBaseUrl(domain).replace(/\/+$/, '');
  }

  private getQuotaLabels(): QuotaLabels {
    return { base: t('pkg.base'), activity: t('pkg.activity'), enterprise: t('pkg.enterpriseQuota') };
  }

  public isRefreshTokenRejected(refreshToken?: string): boolean {
    const oauth = this.getOAuthService();
    return typeof (oauth as any).isRefreshTokenRejected === 'function' && (oauth as any).isRefreshTokenRejected(refreshToken);
  }

  /** 使用 refreshToken 续期并写回 Store；先采纳宿主同步来的新票，活跃宿主账号预刷新默认交由宿主独占执行 */
  public async tryRefreshAccountToken(
    account: CodeBuddyAccount, store?: AccountStore, options?: TryRefreshOptions
  ): Promise<CodeBuddyAccount | null> {
    const oauth = this.getOAuthService();
    const isRejectedFn = (rt: string) =>
      typeof (oauth as any).isRefreshTokenRejected === 'function' && (oauth as any).isRefreshTokenRejected(rt);

    if (store) {
      await syncHostTokensToStore(store, {
        ...(options?.hostOwnershipOptions || {}),
        isRefreshTokenRejected: isRejectedFn
      }).catch(() => {});
      const synced = typeof store.get === 'function' ? (store.get(account.id) || store.get(account.uid)) : undefined;
      if (
        synced &&
        synced.accessToken &&
        synced.accessToken !== account.accessToken &&
        synced.status !== 'expired' &&
        (!synced.expiresAt || synced.expiresAt > Date.now() + 60_000)
      ) {
        return synced;
      }
    }

    if (
      !options?.forceRefresh &&
      options?.reason === 'pre_expiry' &&
      account.status !== 'expired' &&
      isHostOwnedActiveAccount(account, options?.hostOwnershipOptions)
    ) {
      return null;
    }

    if (!account.refreshToken) return null;
    if (isRejectedFn(account.refreshToken)) {
      if (store && typeof store.updateStatus === 'function' && account.status !== 'expired') {
        await store.updateStatus(account.id, 'expired').catch(() => {});
      }
      return null;
    }
    try {
      const domainArg = this.baseUrl !== API_ENDPOINTS.CODEBUDDY_CN_BASE ? this.baseUrl : account.domain;
      const entId = extractEnterpriseInfo(account).enterpriseId || undefined;
      const refreshed = typeof (oauth as any).refreshAccountWithLock === 'function'
        ? await (oauth as any).refreshAccountWithLock(account, store, { domain: domainArg, enterpriseId: entId, skipHostSync: Boolean(store) })
        : await oauth.refreshAccessToken(account.refreshToken, domainArg, entId);
      if (!refreshed?.accessToken) return null;
      const tokenPatch: Partial<Omit<CodeBuddyAccount, 'id'>> = {
        accessToken: refreshed.accessToken,
        ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
        expiresAt: Date.now() + (refreshed.expiresIn || 7200) * 1000
      };
      const updated: CodeBuddyAccount = { ...account, ...tokenPatch, status: account.status === 'expired' ? 'idle' : account.status };
      if (store) {
        const latest = typeof store.get === 'function' ? store.get(account.id) : undefined;
        if (latest?.status === 'expired' && typeof store.updateStatus === 'function') await store.updateStatus(account.id, 'idle', tokenPatch);
        else await this.persistCheckedFields(store, account, tokenPatch);
      }
      return updated;
    } catch (err: any) {
      if (isAuthRefreshPermanentRejection(err) && store && typeof store.updateStatus === 'function') {
        await store.updateStatus(account.id, 'expired').catch(() => {});
      }
      return null;
    }
  }

  /** 从 /v2/plugin/accounts 探测历史存量账号绑定的企业租户身份（显式个人号跳过防串企） */
  public async discoverEnterpriseIdentity(account: CodeBuddyAccount): Promise<EnterpriseIdentity | null> {
    if (!account.accessToken || isExplicitPersonalAccount(account)) return null;
    const base = this.resolveEndpointBase(account.domain);
    try {
      const res = await httpRequest<{ code: number; data?: { accounts?: Array<Record<string, any>> } }>(
        base + API_ENDPOINTS.OAUTH_ACCOUNTS,
        { method: 'GET', headers: buildAuthHeaders({ ...account, uid: undefined }, base), timeout: 8000 }
      );
      const list = res.status === 200 && res.data?.code === 0 ? res.data?.data?.accounts : null;
      if (!Array.isArray(list) || list.length === 0) return null;
      if (list.some((a) => a && String(a.uid || '') === account.uid && !a.enterpriseId)) return null;

      const byUid = list.find((a) => a && String(a.uid || '') === account.uid && a.enterpriseId);
      const entOnly = list.filter((a) => a && a.enterpriseId && a.pluginEnabled !== false);
      const picked = byUid || (!list.some((a) => a && !a.enterpriseId) && entOnly.length === 1 ? entOnly[0] : null);
      if (!picked?.enterpriseId) return null;
      return {
        enterpriseId: String(picked.enterpriseId).trim(),
        enterpriseName: String(picked.enterpriseName || picked.enterprise_name || '').trim(),
        accountType: String(picked.type || picked.accountType || '').trim()
      };
    } catch { return null; }
  }

  private async queryEnterpriseQuotaWithState(account: CodeBuddyAccount, ent: EnterpriseIdentity): Promise<QuotaQueryOutcome> {
    if (!account.accessToken || !account.uid || !ent.enterpriseId) {
      return { quota: null, unauthorized: false, error: t('err.ciNoToken', account.email) };
    }
    const base = this.resolveEndpointBase(account.domain);
    try {
      const res = await httpRequest<any>(base + API_ENDPOINTS.ENTERPRISE_USER_USAGE, {
        method: 'POST',
        headers: buildAuthHeaders(account, base, { 'Content-Type': 'application/json' }, ent.enterpriseId),
        body: {}, timeout: 10000, retries: 2
      });
      if (isUnauthorizedResponse(res)) return { quota: null, unauthorized: true, error: res.data?.msg || `HTTP ${res.status}` };
      if (res.status !== 200 || !res.data || (res.data.code !== undefined && res.data.code !== 0)) {
        return { quota: null, unauthorized: false, error: res.data?.msg || `HTTP ${res.status}` };
      }
      const parsed = parseEnterpriseQuotaPayload(res.data?.data?.data || res.data?.data || res.data, ent, this.getQuotaLabels());
      return { quota: parsed, unauthorized: false, error: parsed ? undefined : 'invalid enterprise quota payload' };
    } catch (err: any) { return { quota: null, unauthorized: false, error: err?.message || String(err) }; }
  }

  public async queryEnterpriseRemainingQuota(account: CodeBuddyAccount, ent: EnterpriseIdentity): Promise<DetailedQuotaResult | null> {
    return (await this.queryEnterpriseQuotaWithState(account, ent)).quota;
  }

  private async queryQuotaWithState(account: CodeBuddyAccount): Promise<QuotaQueryOutcome> {
    if (!account.accessToken || !account.uid) return { quota: null, unauthorized: false, error: t('err.ciNoToken', account.email) };
    const existingEnt = extractEnterpriseInfo(account);
    if (existingEnt.enterpriseId) return this.queryEnterpriseQuotaWithState(account, existingEnt);

    const base = this.resolveEndpointBase(account.domain);
    const labels = this.getQuotaLabels();
    const headers = buildAuthHeaders(account, base, { 'Content-Type': 'application/json' }, '');
    let emptyPersonalQuota: DetailedQuotaResult | null = null;
    let lastError: string | undefined;

    // 通道 1：5.0.0 官方聚合接口
    try {
      const res = await httpRequest<any>(base + API_ENDPOINTS.USER_RESOURCE_SUMMARY, { method: 'POST', headers, body: {}, timeout: 10000, retries: 2 });
      if (isUnauthorizedResponse(res)) return { quota: null, unauthorized: true, error: res.data?.msg || `HTTP ${res.status}` };
      if (res.status === 200 && res.data?.code === 0 && res.data?.data) {
        const parsed = parseUserResourceSummary(res.data.data, labels);
        if (parsed) {
          if (!parsed.empty) return { quota: parsed.quota, unauthorized: false };
          emptyPersonalQuota = parsed.quota;
        }
      } else if (res.status !== 404) {
        lastError = res.data?.msg || `HTTP ${res.status}`;
      }
    } catch (err: any) { lastError = err?.message || String(err); }

    // 通道 2：旧分页接口兜底
    try {
      const res = await httpRequest<any>(base + API_ENDPOINTS.USER_RESOURCE, {
        method: 'POST', headers, body: { PageNumber: 1, PageSize: 100, ProductCode: 'p_tcaca', Status: [0, 3] }, timeout: 10000, retries: 2
      });
      if (isUnauthorizedResponse(res)) return { quota: null, unauthorized: true, error: res.data?.msg || `HTTP ${res.status}` };
      if (res.status === 200 && res.data?.code === 0) {
        const parsed = parseLegacyUserResourceAccounts(res.data?.data?.Response?.Data?.Accounts || [], labels);
        if (parsed) return { quota: parsed, unauthorized: false };
        if (!emptyPersonalQuota) emptyPersonalQuota = buildEmptyPersonalQuota(labels, 0);
      } else {
        lastError = res.data?.msg || `HTTP ${res.status}`;
      }
    } catch (err: any) { lastError = err?.message || String(err); }

    // 通道 3：历史存量企业号回溯探测
    const discovered = await this.discoverEnterpriseIdentity(account);
    if (discovered?.enterpriseId) return this.queryEnterpriseQuotaWithState(account, discovered);

    return emptyPersonalQuota
      ? { quota: emptyPersonalQuota, unauthorized: false }
      : { quota: null, unauthorized: false, error: lastError };
  }

  public async queryRealRemainingQuota(account: CodeBuddyAccount): Promise<DetailedQuotaResult | null> {
    return (await this.queryQuotaWithState(account)).quota;
  }

  public async queryStatus(account: CodeBuddyAccount): Promise<CheckinStatusResult> {
    if (!account.accessToken) throw new Error(t('err.ciNoToken', account.email));
    const base = this.resolveEndpointBase(account.domain);
    const headers = buildAuthHeaders(account, base, { 'Content-Type': 'application/json' });

    let rawData: any = null;
    let sawUnauthorized = false;
    const endpoints = [API_ENDPOINTS.CHECKIN_ACTIVITY_STATUS, API_ENDPOINTS.CHECKIN_STATUS_LEGACY];
    for (let i = 0; i < endpoints.length && !rawData && !sawUnauthorized; i++) {
      try {
        const res = await httpRequest<{ code: number; msg: string; data?: Record<string, any> }>(
          `${base}${endpoints[i]}`, { method: 'POST', headers, body: {}, timeout: 10000, retries: 2 }
        );
        if (isUnauthorizedResponse(res)) sawUnauthorized = true;
        else if (res.status === 200 && res.data?.code === 0 && res.data.data) rawData = res.data.data;
      } catch (err: any) {
        if (i === endpoints.length - 1) throw new Error(t('err.statusQueryFailed', err.message));
      }
    }

    if (sawUnauthorized) {
      const authErr: any = new Error(t('err.tokenExpiredReauth'));
      authErr.unauthorized = true;
      throw authErr;
    }
    if (!rawData) throw new Error(t('err.statusUnavailable'));

    const todayCheckedIn = Boolean(rawData.today_checked_in ?? rawData.todayCheckedIn);
    const dailyCredit = rawData.daily_credit ?? rawData.dailyCredit ?? 100;
    const lastCheckinDate = Array.isArray(rawData.checkin_dates) && rawData.checkin_dates.length > 0
      ? rawData.checkin_dates[0]
      : (todayCheckedIn ? todayCN() : undefined);

    return {
      active: Boolean(rawData.active ?? true),
      todayCheckedIn,
      streakDays: rawData.streak_days ?? rawData.streakDays ?? 0,
      dailyCredit,
      todayCredit: rawData.today_credit ?? rawData.todayCredit ?? (todayCheckedIn ? dailyCredit : 0),
      totalCredits: rawData.total_credits ?? rawData.totalCredits ?? 0,
      lastCheckinDate,
      themeName: rawData.theme_name || t('ci.activityName'),
      raw: rawData
    };
  }

  public async executeDailyCheckin(account: CodeBuddyAccount): Promise<CheckinExecutionResult> {
    const resBase = baseExecResult(account);
    if (!account.accessToken) {
      resBase.error = t('err.ciNoToken', account.email);
      resBase.message = t('err.checkinNoCred');
      return resBase;
    }
    const base = this.resolveEndpointBase(account.domain);
    try {
      const res = await httpRequest<{ code: number; msg: string; data?: Record<string, any> }>(
        `${base}${API_ENDPOINTS.DAILY_CHECKIN}`,
        { method: 'POST', headers: buildAuthHeaders(account, base, { 'Content-Type': 'application/json' }), body: {}, timeout: 10000 }
      );
      if (res.status === 200 && res.data?.code === 0) {
        const d = res.data.data || {};
        const credit = d.today_credit ?? d.reward ?? 100;
        const streak = d.streak_days ?? d.streakDays ?? (account.checkinStreak || 0) + 1;
        return { ...resBase, success: true, creditAwarded: credit, streakDays: streak, message: t('ci.checkinOk', credit, streak), raw: d };
      }
      const errMsg = res.data?.msg || `HTTP ${res.status}`;
      if (/已签到|已领取|repeat|already/i.test(errMsg)) {
        return { ...resBase, success: true, alreadyCheckedIn: true, message: t('ci.alreadyChecked', errMsg) };
      }
      return { ...resBase, error: errMsg, message: t('ci.checkinFailed', errMsg) };
    } catch (err: any) {
      return { ...resBase, error: err.message, message: t('ci.checkinError', err.message) };
    }
  }

  private buildQuotaPatch(realQuota: DetailedQuotaResult | null): Partial<CodeBuddyAccount> {
    if (!realQuota) return {};
    return {
      totalCredits: realQuota.quotaUnlimited ? undefined : (realQuota.totalCredits ?? 0),
      quotaUnlimited: Boolean(realQuota.quotaUnlimited),
      ...(realQuota.quotaResetAt !== undefined ? { quotaResetAt: realQuota.quotaResetAt } : {}),
      ...(realQuota.enterpriseId ? { enterpriseId: realQuota.enterpriseId } : {}),
      ...(realQuota.enterpriseName ? { enterpriseName: realQuota.enterpriseName } : {}),
      ...(realQuota.accountType ? { accountType: realQuota.accountType } : {}),
      ...(realQuota.paymentType ? { paymentType: realQuota.paymentType } : {}),
      basePackage: realQuota.basePackage,
      activityPackage: realQuota.activityPackage
    };
  }

  private async persistCheckedFields(store: AccountStore, account: CodeBuddyAccount, fields: Partial<Omit<CodeBuddyAccount, 'id'>>): Promise<void> {
    if (typeof store.updateAccountFields === 'function') { await store.updateAccountFields(account.id, fields); return; }
    const latestStatus = typeof store.get === 'function' ? (store.get(account.id)?.status ?? account.status) : account.status;
    await store.updateStatus(account.id, latestStatus, fields);
  }

  public async checkinAccount(account: CodeBuddyAccount, store?: AccountStore): Promise<CheckinExecutionResult> {
    if (!isCnAccount(account.domain)) return baseExecResult(account, { error: t('intl.cnOnlyTitle'), message: t('intl.cnOnlyDetail') });
    let workingAcc = account;
    if (workingAcc.expiresAt && workingAcc.expiresAt <= Date.now() + 60_000 && workingAcc.refreshToken) {
      workingAcc = (await this.tryRefreshAccountToken(workingAcc, store, { reason: 'pre_expiry' })) || workingAcc;
    }

    const persistQuotaAfter = async (streakDays: number, lastDate: string) => {
      if (!store) return;
      const realQuota = await this.queryRealRemainingQuota(workingAcc);
      await this.persistCheckedFields(store, workingAcc, {
        todayCheckedIn: true, checkinStreak: streakDays, ...this.buildQuotaPatch(realQuota),
        lastCheckinDate: lastDate, lastCheckinTime: Date.now()
      });
    };

    let status: CheckinStatusResult | null = null;
    try { status = await this.queryStatus(workingAcc); } catch { /* 直接尝试签到 */ }
    if (status?.todayCheckedIn) {
      await persistQuotaAfter(status.streakDays, status.lastCheckinDate || todayCN());
      return baseExecResult(workingAcc, { success: true, alreadyCheckedIn: true, streakDays: status.streakDays, message: t('ci.syncAlreadyChecked', status.streakDays) });
    }
    const execResult = await this.executeDailyCheckin(workingAcc);
    if (execResult.success) await persistQuotaAfter(execResult.streakDays || (status ? status.streakDays + 1 : 0), todayCN());
    return execResult;
  }

  /** 同步单个账号状态与额度积分至 Store（对已知 CN 个人号并发查配额与签到状态） */
  public async syncAccountStatus(account: CodeBuddyAccount, store?: AccountStore): Promise<CheckinStatusResult> {
    if (!account.accessToken) throw new Error(t('err.ciNoToken', account.email));

    let workingAcc = account;
    let refreshedInCycle = false;
    if (workingAcc.expiresAt && workingAcc.expiresAt <= Date.now() + 60_000 && workingAcc.refreshToken) {
      const refreshed = await this.tryRefreshAccountToken(workingAcc, store, { reason: 'pre_expiry' });
      if (refreshed) { workingAcc = refreshed; refreshedInCycle = true; }
    }

    const hasCustomQuotaOverride = this.queryRealRemainingQuota !== CheckinService.prototype.queryRealRemainingQuota;
    const isCn = isCnAccount(workingAcc.domain);
    const knownEnt = isEnterpriseAccount(workingAcc);
    const canParallelStatus = isCn && !knownEnt && !hasCustomQuotaOverride &&
      (isExplicitPersonalAccount(workingAcc) || Boolean(workingAcc.lastCheckinDate || workingAcc.checkinStreak));

    let quotaOut: QuotaQueryOutcome;
    let parallelStatus: { ok: true; val: CheckinStatusResult } | { ok: false; err: any } | null = null;

    if (canParallelStatus) {
      const [qRes, sRes] = await Promise.all([
        this.queryQuotaWithState(workingAcc),
        this.queryStatus(workingAcc).then((val) => ({ ok: true as const, val }), (err) => ({ ok: false as const, err }))
      ]);
      quotaOut = qRes;
      parallelStatus = sRes;
    } else {
      quotaOut = hasCustomQuotaOverride
        ? { quota: await this.queryRealRemainingQuota(workingAcc), unauthorized: false }
        : await this.queryQuotaWithState(workingAcc);
    }

    if (quotaOut.unauthorized && !refreshedInCycle && workingAcc.refreshToken) {
      const refreshed = await this.tryRefreshAccountToken(workingAcc, store, { reason: 'unauthorized' });
      if (refreshed) {
        workingAcc = refreshed;
        refreshedInCycle = true;
        quotaOut = await this.queryQuotaWithState(workingAcc);
        parallelStatus = null;
      }
    }

    if (quotaOut.unauthorized) {
      if (store && typeof store.updateStatus === 'function') await store.updateStatus(account.id, 'expired');
      throw new Error(t('err.tokenExpiredReauth'));
    }

    const realQuota = quotaOut.quota;
    const isEnt = Boolean(realQuota?.isEnterprise || knownEnt);
    let status: CheckinStatusResult | null = null;

    if (isCn && !isEnt) {
      try {
        if (parallelStatus) {
          if (parallelStatus.ok) status = parallelStatus.val;
          else throw parallelStatus.err;
        } else {
          status = await this.queryStatus(workingAcc);
        }
      } catch (err: any) {
        if (err?.unauthorized && !refreshedInCycle && workingAcc.refreshToken) {
          const refreshed = await this.tryRefreshAccountToken(workingAcc, store, { reason: 'unauthorized' });
          if (refreshed) {
            workingAcc = refreshed;
            refreshedInCycle = true;
            try { status = await this.queryStatus(workingAcc); } catch { /* fall through */ }
          }
        }
        if (!status && !realQuota) {
          if (err?.unauthorized && store && typeof store.updateStatus === 'function') await store.updateStatus(account.id, 'expired');
          throw err;
        }
      }
    } else if (!realQuota) {
      throw new Error(quotaOut.error || t('err.statusUnavailable'));
    }

    const finalCredits = realQuota ? (realQuota.totalCredits ?? 0) : (typeof workingAcc.totalCredits === 'number' ? workingAcc.totalCredits : 0);
    const effectiveStatus: CheckinStatusResult = status || {
      active: !isEnt, todayCheckedIn: Boolean(workingAcc.todayCheckedIn), streakDays: workingAcc.checkinStreak || 0,
      dailyCredit: 0, todayCredit: 0, totalCredits: finalCredits, lastCheckinDate: workingAcc.lastCheckinDate
    };

    if (store) {
      await this.persistCheckedFields(store, workingAcc, {
        ...this.buildQuotaPatch(realQuota),
        lastCheckinTime: Date.now(),
        ...(status ? { todayCheckedIn: status.todayCheckedIn, checkinStreak: status.streakDays, lastCheckinDate: status.lastCheckinDate } : {})
      });
    }
    if (!realQuota && quotaOut.error) throw new Error(quotaOut.error);
    return { ...effectiveStatus, totalCredits: finalCredits };
  }

  /** 批量同步号池状态与额度积分（有界并发 + Store 批处理单次加密落盘） */
  public async batchSyncStatusDetailed(
    accounts: CodeBuddyAccount[],
    store?: AccountStore,
    options?: { concurrency?: number; delayMs?: number }
  ): Promise<BatchSyncReport> {
    const report: BatchSyncReport = { total: accounts.length, synced: 0, skipped: 0, failed: 0, errors: [] };
    const eligible: CodeBuddyAccount[] = [];
    const oauth = this.getOAuthService();
    const isRejected = (rt?: string) => typeof (oauth as any).isRefreshTokenRejected === 'function' && (oauth as any).isRefreshTokenRejected(rt);
    for (const acc of accounts) {
      if (acc.status === 'disabled' || (acc.status === 'expired' && (!acc.refreshToken || isRejected(acc.refreshToken)))) report.skipped++;
      else eligible.push(acc);
    }

    const concurrency = options?.concurrency ?? DEFAULT_BATCH_SYNC_CONCURRENCY;
    const delayMs = options?.delayMs ?? 0;

    const runAll = async () => {
      const outcomes = await mapWithConcurrency(eligible, concurrency, async (acc) => {
        try {
          await this.syncAccountStatus(acc, store);
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          return { ok: true as const };
        } catch (err: any) {
          const label = acc.displayName || acc.nickname || acc.email || acc.id;
          return { ok: false as const, error: `${label}: ${err?.message || String(err)}` };
        }
      });
      for (const o of outcomes) {
        if (o.ok) report.synced++;
        else { report.failed++; report.errors.push(o.error); }
      }
    };

    if (store && typeof store.batch === 'function') await store.batch(runAll);
    else await runAll();
    return report;
  }

  public async batchSyncStatus(accounts: CodeBuddyAccount[], store?: AccountStore): Promise<number> {
    return (await this.batchSyncStatusDetailed(accounts, store)).synced;
  }

  /** 批量为号池中全量账号执行签到（保留节流防风控，写盘统一批处理合并） */
  public async batchCheckin(accounts: CodeBuddyAccount[], store?: AccountStore): Promise<BatchCheckinReport> {
    const report: BatchCheckinReport = { total: accounts.length, successCount: 0, alreadyCheckedInCount: 0, failedCount: 0, totalCreditsAwarded: 0, results: [] };
    const runAll = async () => {
      for (const acc of accounts) {
        if (!isCnAccount(acc.domain)) {
          report.failedCount++;
          report.results.push(baseExecResult(acc, { message: t('intl.skipIntl') }));
          continue;
        }
        if (acc.status === 'disabled' || (acc.status === 'expired' && !acc.refreshToken)) {
          report.failedCount++;
          report.results.push(baseExecResult(acc, { message: t('ci.skipUnavailable', acc.status) }));
          continue;
        }
        if (isEnterpriseAccount(acc)) {
          report.alreadyCheckedInCount++;
          report.results.push(baseExecResult(acc, { success: true, alreadyCheckedIn: true, message: t('ci.skipEnterprise') }));
          continue;
        }
        const res = await this.checkinAccount(acc, store);
        report.results.push(res);
        if (res.success) {
          if (res.alreadyCheckedIn) report.alreadyCheckedInCount++;
          else { report.successCount++; report.totalCreditsAwarded += res.creditAwarded; }
        } else report.failedCount++;
        await new Promise((r) => setTimeout(r, 300));
      }
    };
    if (store && typeof store.batch === 'function') await store.batch(runAll);
    else await runAll();
    return report;
  }
}
