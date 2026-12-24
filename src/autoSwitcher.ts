import { EventEmitter } from 'events';
import { CodeBuddyAccount, AccountStore, resolveAccountDisplayName } from './accountStore';
import { SeamlessSwitcher, SwitchResult } from './seamlessSwitcher';
import { OAuthService, isAuthRefreshPermanentRejection } from './oauthService';
import { HostOwnershipOptions, isHostOwnedActiveAccount, syncHostTokensToStore } from './hostTokenSync';
import { httpRequest } from './httpClient';
import { getOtherLockedUids } from './accountLock';
import { API_ENDPOINTS, getCodeBuddyBaseUrl } from './constants';
import { UsageTracker } from './usageTracker';
import { t } from './i18n';
import { buildAuthHeaders, extractEnterpriseInfo, isCnAccount, mapWithConcurrency } from './domain';
import { getVscodeSafe } from './host';
import { ActiveTurnInfo, WaitTurnIdleOptions, detectActiveTurn, waitForTurnIdle } from './turnActivityDetector';

export type RotationStrategy = 'highest_quota' | 'lru' | 'round_robin' | 'health_priority';
const VALID_STRATEGIES = new Set<RotationStrategy>(['highest_quota', 'lru', 'round_robin', 'health_priority']);

function combinedQuotaPercent(acc: CodeBuddyAccount): number | null {
  if (acc.quotaUnlimited) return 100;
  const { basePackage: base, activityPackage: act } = acc;
  if (base && act) {
    const total = Math.max(0, base.total || 0) + Math.max(0, act.total || 0);
    if (total > 0) return Math.max(0, Math.min(100, ((base.remain || 0) + (act.remain || 0)) / total * 100));
  }
  return act && act.total > 0 ? (act.percent ?? Math.max(0, Math.min(100, (act.remain || 0) / act.total * 100))) : null;
}

export interface RotationEvent {
  fromUid: string; toUid: string; targetAccount: CodeBuddyAccount;
  reason: 'quota_exhausted' | 'rate_limited_429' | 'token_expired' | 'manual'; timestamp: number;
}
export interface AutoSwitcherOptions {
  strategy?: RotationStrategy; defaultCooldownMs?: number; autoRefreshTokens?: boolean; usageTracker?: UsageTracker;
  turnDetector?: () => ActiveTurnInfo;
  waitTurnIdle?: (options?: WaitTurnIdleOptions) => Promise<{ idle: boolean; waitedMs: number; timedOut: boolean }>;
  quotaDeferMs?: number;
  hostOwnershipOptions?: HostOwnershipOptions;
}

/** 额度见底 / 429 速率限制自动轮换调度器 */
export class AutoSwitcher extends EventEmitter {
  private store: AccountStore;
  private switcher: SeamlessSwitcher;
  private oauthService: OAuthService;
  private usageTracker?: UsageTracker;
  private lockedStrategy?: RotationStrategy;
  private _lastRoundRobinId: string | null = null;
  private defaultCooldownMs: number;
  private autoRefreshTokens: boolean;
  private monitorTimer: NodeJS.Timeout | null = null;
  private quotaGuardTimer: NodeJS.Timeout | null = null;
  private quotaDeferTimer: NodeJS.Timeout | null = null;
  private turnDetector: () => ActiveTurnInfo;
  private waitTurnIdleFn: (options?: WaitTurnIdleOptions) => Promise<{ idle: boolean; waitedMs: number; timedOut: boolean }>;
  private quotaDeferMs: number;
  private hostOwnershipOptions?: HostOwnershipOptions;
  private isRotating: boolean = false;
  private lastAutoSwitchAt: number = 0;
  private getConfig: (() => { enabled: boolean; thresholdPercent: number; cooldownMinutes: number } | null) | null = null;
  private tokenRefreshLeaderCheck: (() => boolean) | null = null;
  private breakerTrippedUntil: number = 0;
  private switchTimestamps: number[] = [];
  private lastRefreshFailAt: Map<string, number> = new Map();

  constructor(store: AccountStore, switcher?: SeamlessSwitcher, oauthService?: OAuthService, options?: AutoSwitcherOptions) {
    super();
    this.store = store;
    this.switcher = switcher || new SeamlessSwitcher();
    this.oauthService = oauthService || new OAuthService();
    if (oauthService && typeof this.switcher.setOAuthService === 'function' && !this.switcher.hasOAuthService?.()) {
      this.switcher.setOAuthService(oauthService);
    }
    this.usageTracker = options?.usageTracker;
    this.lockedStrategy = options?.strategy;
    this.defaultCooldownMs = options?.defaultCooldownMs || 5 * 60 * 1000;
    this.autoRefreshTokens = options?.autoRefreshTokens ?? true;
    this.turnDetector = options?.turnDetector || (() => detectActiveTurn());
    this.waitTurnIdleFn = options?.waitTurnIdle || ((opts) => waitForTurnIdle(opts));
    this.quotaDeferMs = options?.quotaDeferMs ?? 5000;
    this.hostOwnershipOptions = options?.hostOwnershipOptions;
  }

  public setStrategy(strategy?: RotationStrategy): void { this.lockedStrategy = strategy; }
  public setTokenRefreshLeaderCheck(check: (() => boolean) | null): void { this.tokenRefreshLeaderCheck = check; }
  public noteManualSwitch(): void { this.lastAutoSwitchAt = Date.now(); }
  public isCircuitBreakerTripped(): boolean { return Date.now() < this.breakerTrippedUntil; }

  public getEffectiveStrategy(): RotationStrategy {
    if (this.lockedStrategy && VALID_STRATEGIES.has(this.lockedStrategy)) return this.lockedStrategy;
    const configured = getVscodeSafe()?.workspace?.getConfiguration('buddyRelay')?.get('autoSwitch.strategy', 'highest_quota');
    return configured && VALID_STRATEGIES.has(configured) ? configured : 'highest_quota';
  }

  public checkCircuitBreaker(): void {
    const now = Date.now();
    if (now < this.breakerTrippedUntil) {
      throw new Error(`[AutoSwitcher] ${t('act.breakerTripped')} (剩余冷却 ${Math.ceil((this.breakerTrippedUntil - now) / 1000)} 秒)`);
    }
    this.switchTimestamps = this.switchTimestamps.filter((ts) => now - ts <= 60_000);
    if (this.switchTimestamps.length >= 5) {
      this.breakerTrippedUntil = now + 120_000;
      this.usageTracker?.recordAction({
        type: 'warn', accountId: 'system', accountName: t('act.scheduler'),
        title: t('act.breakerTripped'), detail: t('act.breakerDetail', this.switchTimestamps.length)
      });
      this.emit('circuit_breaker', { trippedUntil: this.breakerTrippedUntil, count: this.switchTimestamps.length });
      throw new Error(`[AutoSwitcher] 触发切号频率熔断器：60秒内切号已达 ${this.switchTimestamps.length} 次，暂停自动切号 2 分钟以保护号池`);
    }
    this.switchTimestamps.push(now);
  }

  /** 候选账号轻量探针预检 */
  public async probeAccount(account: CodeBuddyAccount): Promise<{ valid: boolean; reason?: string }> {
    const ent = extractEnterpriseInfo(account);
    if (!ent.enterpriseId && !isCnAccount(account.domain)) return { valid: true, reason: 'intl_skip_probe' };
    const baseUrl = /^https?:\/\//i.test(account.domain || '')
      ? account.domain.replace(/\/+$/, '')
      : getCodeBuddyBaseUrl(account.domain);
    const url = ent.enterpriseId
      ? `${baseUrl}${API_ENDPOINTS.ENTERPRISE_USER_USAGE}`
      : `${baseUrl}${API_ENDPOINTS.CHECKIN_ACTIVITY_STATUS}`;
    try {
      const res = await httpRequest(url, {
        method: 'POST', headers: buildAuthHeaders(account, baseUrl, { 'Content-Type': 'application/json' }, ent.enterpriseId), body: {}, timeout: 6000
      });
      if (res.status === 401 || res.data?.code === 401) {
        const isRejectedFn = (rt: string) =>
          typeof (this.oauthService as any).isRefreshTokenRejected === 'function' && (this.oauthService as any).isRefreshTokenRejected(rt);
        // 先尝试从宿主同步刚刷新出的新令牌（adopt_newer_login），避免白白消耗一次性 RT
        const prevAccess = account.accessToken;
        await syncHostTokensToStore(this.store, {
          ...(this.hostOwnershipOptions || {}),
          isRefreshTokenRejected: isRejectedFn
        }).catch(() => {});
        const synced = this.store.get(account.id) || this.store.get(account.uid);
        if (synced && synced.accessToken && synced.accessToken !== prevAccess && synced.status !== 'expired') {
          account.accessToken = synced.accessToken;
          if (synced.refreshToken) account.refreshToken = synced.refreshToken;
          if (synced.expiresAt) account.expiresAt = synced.expiresAt;
          if (synced.authRaw) account.authRaw = synced.authRaw;
          const recheck = await httpRequest(url, {
            method: 'POST', headers: buildAuthHeaders(account, baseUrl, { 'Content-Type': 'application/json' }, ent.enterpriseId), body: {}, timeout: 6000
          });
          if (recheck.status !== 401 && recheck.data?.code !== 401) {
            if (recheck.status === 429 || recheck.data?.code === 429) {
              await this.store.markRateLimited(account.id, this.defaultCooldownMs);
              return { valid: false, reason: t('err.probeRateLimited') };
            }
            return { valid: true, reason: 'adopted_host_token' };
          }
        }
        const refreshTok = account.refreshToken || (account.authRaw as any)?.refreshToken;
        const isRejected = Boolean(refreshTok) && isRejectedFn(refreshTok);
        if (refreshTok && !isRejected) {
          try {
            const refreshed = typeof (this.oauthService as any).refreshAccountWithLock === 'function'
              ? await (this.oauthService as any).refreshAccountWithLock(account, this.store, { domain: account.domain, enterpriseId: ent.enterpriseId || undefined })
              : await this.oauthService.refreshAccessToken(refreshTok, account.domain, ent.enterpriseId || undefined);
            account.accessToken = refreshed.accessToken;
            if (refreshed.refreshToken) account.refreshToken = refreshed.refreshToken;
            account.expiresAt = Date.now() + (refreshed.expiresIn || 7200) * 1000;
            if (account.status === 'expired') account.status = 'idle';
            await this.store.upsert(account);
            return { valid: true, reason: 'refreshed_on_probe' };
          } catch { /* 刷新失败则按真实过期处理 */ }
        }
        await this.store.updateStatus(account.id, 'expired');
        return { valid: false, reason: t('err.probeUnauthorized') };
      }
      if (res.status === 429 || res.data?.code === 429) { await this.store.markRateLimited(account.id, this.defaultCooldownMs); return { valid: false, reason: t('err.probeRateLimited') }; }
      return res.status === 200 && res.data?.code === 0 ? { valid: true } : { valid: true, reason: `HTTP ${res.status}` };
    } catch { return { valid: true, reason: 'network_warn' }; }
  }

  private sortCandidates(candidates: CodeBuddyAccount[], all: CodeBuddyAccount[], anchorUid?: string): void {
    const strategy = this.getEffectiveStrategy();
    if (strategy === 'highest_quota') {
      candidates.sort((a, b) => {
        const aPct = combinedQuotaPercent(a) ?? (a.totalCredits != null ? -1 : -2);
        const bPct = combinedQuotaPercent(b) ?? (b.totalCredits != null ? -1 : -2);
        return bPct !== aPct ? bPct - aPct : (a.lastUsed || 0) - (b.lastUsed || 0);
      });
      return;
    }
    if (strategy === 'health_priority') {
      candidates.sort((a, b) =>
        ((b.checkinStreak || 0) - (a.checkinStreak || 0)) ||
        ((combinedQuotaPercent(b) ?? -1) - (combinedQuotaPercent(a) ?? -1)) ||
        ((a.lastUsed || 0) - (b.lastUsed || 0))
      );
      return;
    }
    if (strategy === 'round_robin') {
      const byStableOrder = (a: CodeBuddyAccount, b: CodeBuddyAccount) => (a.createdAt || 0) - (b.createdAt || 0) || a.id.localeCompare(b.id);
      candidates.sort(byStableOrder);
      const anchor = candidates.length > 1 ? (this._lastRoundRobinId || anchorUid) : undefined;
      if (!anchor) return;
      const candIdx = candidates.findIndex((c) => c.id === anchor || c.uid === anchor);
      if (candIdx >= 0) { candidates.splice(0, candidates.length, ...candidates.slice(candIdx + 1), ...candidates.slice(0, candIdx + 1)); return; }
      const orderedAll = [...all].sort(byStableOrder);
      const anchorIdx = orderedAll.findIndex((c) => c.id === anchor || c.uid === anchor);
      if (anchorIdx >= 0) {
        const rank = new Map<string, number>(orderedAll.map((item, idx) => [item.id, idx > anchorIdx ? idx - anchorIdx : orderedAll.length + idx - anchorIdx]));
        candidates.sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
      }
      return;
    }
    candidates.sort((a, b) => (a.lastUsed || 0) - (b.lastUsed || 0));
  }

  public getCandidateAccounts(currentUid?: string): CodeBuddyAccount[] {
    const all = this.store.getAll();
    const now = Date.now();
    const otherLocked = getOtherLockedUids();
    const activeId = this.store.getActive()?.id;
    const candidates: CodeBuddyAccount[] = [];

    for (const acc of all) {
      if (acc.status === 'rate_limited' && acc.rateLimitUntil && acc.rateLimitUntil <= now) {
        acc.status = activeId === acc.id ? 'active' : 'idle';
        delete acc.rateLimitUntil;
        this.store.clearRateLimit(acc.id).catch(() => {});
      }
      if (acc.status === 'disabled' || acc.status === 'expired') continue;
      if (acc.status === 'rate_limited' && acc.rateLimitUntil && acc.rateLimitUntil > now) continue;
      if ((currentUid && (acc.uid === currentUid || acc.id === currentUid)) || otherLocked.has(acc.uid)) continue;
      candidates.push(acc);
    }
    this.sortCandidates(candidates, all, currentUid || activeId);
    return candidates;
  }

  public getNextAvailableAccount(currentUid?: string): CodeBuddyAccount | null {
    return this.getCandidateAccounts(currentUid)[0] || null;
  }

  public async findAndVerifyNextAccount(currentUid?: string): Promise<CodeBuddyAccount | null> {
    for (const cand of this.getCandidateAccounts(currentUid)) {
      const probe = await this.probeAccount(cand);
      if (probe.valid) return cand;
      console.log(`[AutoSwitcher][Probe] 候选 ${resolveAccountDisplayName(cand)} 未通过预检: ${probe.reason}，顺延下一位`);
    }
    return null;
  }

  private recordAndEmitSwitchResult(fromUid: string, next: CodeBuddyAccount, reason: RotationEvent['reason'], res: SwitchResult): void {
    const baseEv = { fromUid, toUid: next.uid, targetAccount: next, reason, timestamp: Date.now() };
    if (res.needsElevation) { this.emit('needs_elevation', { ...baseEv, res }); return; }
    if (res.needsFullRestart) { this.emit('needs_restart', { ...baseEv, res }); return; }
    if (res.success) {
      this._lastRoundRobinId = next.id;
      if (this.usageTracker) {
        const current = this.store.get(fromUid) || this.store.find(fromUid);
        const fromLabel = current ? resolveAccountDisplayName(current) : fromUid;
        const toLabel = resolveAccountDisplayName(next);
        const is429 = reason === 'rate_limited_429';
        const isExpired = reason === 'token_expired';
        this.usageTracker.recordAction({
          type: 'switch', accountId: next.id, accountName: toLabel,
          title: is429 ? t('act.autoSwitch429') : isExpired ? t('act.autoSwitchAuth') : t('act.autoSwitchQuota'),
          detail: is429
            ? t('act.autoSwitch429Detail', fromLabel, toLabel)
            : isExpired
              ? t('act.autoSwitchAuthDetail', fromLabel, toLabel)
              : t('act.autoSwitchQuotaDetail', fromLabel, toLabel)
        });
      }
      this.emit('rotation', baseEv as RotationEvent);
      return;
    }
    this.emit('rotation_failed', { ...baseEv, res });
  }

  private async executeRotation(
    currentUid: string, reason: 'quota_exhausted' | 'rate_limited_429' | 'token_expired', emptyMsg: string, beforePick?: () => Promise<void>
  ): Promise<SwitchResult> {
    if (this.isRotating) throw new Error(t('err.concurrentSwitch'));
    this.checkCircuitBreaker();
    this.isRotating = true;
    try {
      if (beforePick) await beforePick();
      const next = await this.findAndVerifyNextAccount(currentUid);
      if (!next) throw new Error(emptyMsg);
      const res = await this.switcher.switchAccount(next, this.store);
      this.recordAndEmitSwitchResult(currentUid, next, reason, res);
      return res;
    } finally { this.isRotating = false; }
  }

  public handleQuotaExhausted(currentUid: string, _reasonMessage: string = t('err.quotaExhausted')): Promise<SwitchResult> {
    return this.executeRotation(currentUid, 'quota_exhausted', t('err.noHealthyBackup'));
  }

  public handleRateLimit429(currentUid: string, cooldownMs?: number, _reasonMessage: string = t('err.upstream429')): Promise<SwitchResult> {
    const cooldown = cooldownMs || this.defaultCooldownMs;
    return this.executeRotation(currentUid, 'rate_limited_429', t('err.noBackupOn429', Math.round(cooldown / 1000)), () => this.store.markRateLimited(currentUid, cooldown));
  }

  public async handlePassiveRateLimit(uid: string, model: string, resetAt: number): Promise<void> {
    const cfg = getVscodeSafe()?.workspace?.getConfiguration('buddyRelay');
    if (cfg && (!cfg.get('autoSwitch.enabled', true) || !cfg.get('autoSwitch.on429', true))) return;
    const cooldownMinutes = Math.max(1, cfg ? cfg.get('autoSwitch.cooldownMinutes', 5) : 5);
    const active = this.store.getActive();
    if (!active || active.uid !== uid || this.isRotating || this.isCircuitBreakerTripped()) return;
    if (this.lastAutoSwitchAt && Date.now() - this.lastAutoSwitchAt < cooldownMinutes * 60_000) return;

    this.usageTracker?.recordAction({
      type: 'warn', accountId: active.id, accountName: resolveAccountDisplayName(active),
      title: t('act.autoSwitch429'), detail: `${model || 'unknown'} (${t('status.rateLimited')})`
    });
    try {
      // 等待当前失败轮次在 agent-harness 内落回 idle，避免切号信号与收尾写入相撞触发会话恢复横幅
      await this.waitTurnIdleFn({ maxWaitMs: 2500, pollMs: 200, settleMs: 400 });
      const currentAfterWait = this.store.getActive();
      if (!currentAfterWait || currentAfterWait.uid !== uid || this.isRotating || this.isCircuitBreakerTripped()) return;
      const res = await this.handleRateLimit429(uid, Math.max(60_000, resetAt - Date.now()), model);
      if (res.success && !res.needsElevation && !res.needsFullRestart) this.lastAutoSwitchAt = Date.now();
    } catch (err: any) { console.warn(`[AutoSwitcher][429] 被动限流自动切换失败: ${err?.message || err}`); }
  }

  public async handlePassiveAuthExpired(uid: string): Promise<void> {
    const active = this.store.getActive();
    if (!active || (uid && active.uid !== uid) || this.isRotating || this.isCircuitBreakerTripped()) return;
    const probe = await this.probeAccount(active);
    if (probe.valid) {
      if (probe.reason === 'refreshed_on_probe') {
        await this.switcher.switchAccount(active, this.store).catch(() => {});
      }
      return;
    }
    const cfg = getVscodeSafe()?.workspace?.getConfiguration('buddyRelay');
    if (cfg && !cfg.get('autoSwitch.enabled', true)) return;
    try {
      await this.waitTurnIdleFn({ maxWaitMs: 2500, pollMs: 200, settleMs: 300 });
      if (this.isRotating || this.isCircuitBreakerTripped()) return;
      const res = await this.executeRotation(active.uid, 'token_expired', t('err.noHealthyBackup'));
      if (res.success && !res.needsElevation && !res.needsFullRestart) this.lastAutoSwitchAt = Date.now();
    } catch (err: any) { console.warn(`[AutoSwitcher][3004] 登录失效自动切换失败: ${err?.message || err}`); }
  }

  public startMonitor(intervalMs: number = 60_000): void {
    if (!this.monitorTimer) this.monitorTimer = setInterval(() => { this.runHealthCycle().catch(() => {}); }, intervalMs);
  }

  public stopMonitor(): void {
    if (this.monitorTimer) { clearInterval(this.monitorTimer); this.monitorTimer = null; }
    this.stopQuotaGuard();
  }

  private async checkQuotaGuardOnce(): Promise<void> {
    try {
      const cfg = this.getConfig?.();
      if (!cfg?.enabled) return;
      if (this.lastAutoSwitchAt && Date.now() - this.lastAutoSwitchAt < cfg.cooldownMinutes * 60_000) return;
      const active = this.store.getActive();
      const pct = active?.uid ? combinedQuotaPercent(active) : null;
      if (!active?.uid || pct == null || Number.isNaN(pct) || pct > cfg.thresholdPercent) return;
      const turn = this.turnDetector();
      if (turn.active) {
        console.log(`[BuddyRelay][QuotaGuard] 检测到活跃对话轮次 (${turn.lastType || 'running'})，延后 ${this.quotaDeferMs}ms 待本轮结束后切号`);
        if (!this.quotaDeferTimer) {
          this.quotaDeferTimer = setTimeout(() => {
            this.quotaDeferTimer = null;
            void this.checkQuotaGuardOnce();
          }, this.quotaDeferMs);
        }
        return;
      }
      const res = await this.handleQuotaExhausted(active.uid, `剩余算力 ${pct}% 低于阈值 ${cfg.thresholdPercent}%`);
      if (res.success && !res.needsElevation && !res.needsFullRestart) this.lastAutoSwitchAt = Date.now();
    } catch (err: any) { console.warn(`[BuddyRelay][QuotaGuard] 巡检异常: ${err.message}`); }
  }

  public startQuotaGuard(getConfig: () => { enabled: boolean; thresholdPercent: number; cooldownMinutes: number } | null): void {
    if (this.quotaGuardTimer) return;
    this.getConfig = getConfig;
    this.quotaGuardTimer = setInterval(() => { void this.checkQuotaGuardOnce(); }, 60_000);
  }

  public stopQuotaGuard(): void {
    if (this.quotaGuardTimer) { clearInterval(this.quotaGuardTimer); this.quotaGuardTimer = null; }
    if (this.quotaDeferTimer) { clearTimeout(this.quotaDeferTimer); this.quotaDeferTimer = null; }
  }

  public async autoSwitchOn429(cooldownMs?: number): Promise<SwitchResult | null> {
    if (getVscodeSafe()?.workspace?.getConfiguration('buddyRelay')?.get('autoSwitch.on429', true) === false) return null;
    const active = this.store.getActive();
    return active?.uid ? this.handleRateLimit429(active.uid, cooldownMs) : null;
  }

  public async runHealthCycle(): Promise<{ recoveredCount: number; refreshedCount: number }> {
    const isRejectedFn = (rt: string) =>
      typeof (this.oauthService as any).isRefreshTokenRejected === 'function' && (this.oauthService as any).isRefreshTokenRejected(rt);
    await syncHostTokensToStore(this.store, {
      ...(this.hostOwnershipOptions || {}),
      isRefreshTokenRejected: isRejectedFn
    }).catch(() => {});

    const all = this.store.getAll();
    const now = Date.now();
    let recoveredCount = 0;
    let refreshedCount = 0;
    const canRefreshNetwork = !this.tokenRefreshLeaderCheck || this.tokenRefreshLeaderCheck();

    const runAll = async () => {
      const toRefresh: CodeBuddyAccount[] = [];
      for (const acc of all) {
        if (acc.status === 'rate_limited' && acc.rateLimitUntil && acc.rateLimitUntil <= now) {
          await this.store.clearRateLimit(acc.id);
          recoveredCount++;
        }
        if (acc.status === 'disabled' || !canRefreshNetwork || !this.autoRefreshTokens || !acc.refreshToken || !acc.expiresAt) continue;
        // 已被服务端永久拒签（401/12153）的一次性 RT 绝不再重放；未拒签的 expired 账号允许走互斥锁尝试救活一次
        if (isRejectedFn(acc.refreshToken)) continue;
        // 宿主当前独占的在线活跃账号：刷新权交由运行中的宿主 AuthMainService，后台预刷新绝不抢跑消耗一次性 RT
        if (acc.status !== 'expired' && isHostOwnedActiveAccount(acc, this.hostOwnershipOptions)) continue;
        const needsRefresh = (acc.expiresAt - now) < 3600_000 || acc.status === 'expired';
        if (needsRefresh && now - (this.lastRefreshFailAt.get(acc.id) || 0) >= 600_000) toRefresh.push(acc);
      }

      await mapWithConcurrency(toRefresh, 4, async (acc) => {
        try {
          const entId = extractEnterpriseInfo(acc).enterpriseId || undefined;
          const refreshed = typeof (this.oauthService as any).refreshAccountWithLock === 'function'
            ? await (this.oauthService as any).refreshAccountWithLock(acc, this.store, { domain: acc.domain, enterpriseId: entId })
            : await this.oauthService.refreshAccessToken(acc.refreshToken!, acc.domain, entId);
          acc.accessToken = refreshed.accessToken;
          if (refreshed.refreshToken) acc.refreshToken = refreshed.refreshToken;
          acc.expiresAt = now + (refreshed.expiresIn || 7200) * 1000;
          if (acc.status === 'expired') acc.status = 'idle';
          this.lastRefreshFailAt.delete(acc.id);
          await this.store.upsert(acc);
          refreshedCount++;
        } catch (err: any) {
          this.lastRefreshFailAt.set(acc.id, now);
          if (isAuthRefreshPermanentRejection(err) && acc.status !== 'expired') {
            await this.store.updateStatus(acc.id, 'expired').catch(() => {});
          }
        }
      });
    };

    if (typeof this.store.batch === 'function') await this.store.batch(runAll);
    else await runAll();
    return { recoveredCount, refreshedCount };
  }
}
