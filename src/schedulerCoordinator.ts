import * as vscode from 'vscode';
import { AccountStore, CodeBuddyAccount } from './accountStore';
import { SeamlessSwitcher } from './seamlessSwitcher';
import { CheckinService, todayCN } from './checkinService';
import { AutoSwitcher, RotationEvent } from './autoSwitcher';
import { CheckinScheduler } from './checkinScheduler';
import { CooldownLogWatcher } from './cooldownLogWatcher';
import { ModelQuotaService } from './modelQuotaService';
import { UsageTracker } from './usageTracker';
import { TokenLedger } from './tokenLedger';
import { HostTokenSyncWatcher } from './hostTokenSync';
import { acquireLock, tryClaimSchedulerLeader, releaseSchedulerLeader } from './accountLock';
import { checkForUpdates } from './updater';
import { formatAccountLabel } from './importExportService';
import { isCnAccount, isEnterpriseAccount } from './domain';
import { t } from './i18n';

export interface SchedulerCoordinatorDeps {
  store: AccountStore; switcher: SeamlessSwitcher; checkinService: CheckinService;
  autoSwitcher: AutoSwitcher; checkinScheduler: CheckinScheduler; cooldownWatcher: CooldownLogWatcher;
  modelQuotaService?: ModelQuotaService; usageTracker: UsageTracker; tokenLedger?: TokenLedger;
  onStateUpdated: () => void;
  onNotify: (level: 'success' | 'error' | 'warn', message: string, detail?: string) => void;
  onRequestTaskRunAuto: () => Promise<void>;
  onPromptRestart: () => Promise<void>;
  onPromptElevation: (plan: any, acc: CodeBuddyAccount) => Promise<void>;
}

/** 后台调度中枢协调器（定时签到 / 额度守卫 / 并发周期刷新 / 配置热更新 / Leader 选主） */
export class SchedulerCoordinator implements vscode.Disposable {
  private startupTimers: NodeJS.Timeout[] = [];
  private checkinTimer: NodeJS.Timeout | null = null;
  private quotaRefreshTimer: NodeJS.Timeout | null = null;
  private tokenRefreshTimer: NodeJS.Timeout | null = null;
  private modelQuotaHintTimer: NodeJS.Timeout | null = null;
  private hostTokenSyncWatcher: HostTokenSyncWatcher | null = null;
  private lastModelQuotaHintSync = new Map<string, number>();
  private cleanups: Array<() => void> = [];
  private started = false;
  private disposed = false;
  private lastAutoRestartHintAt = 0;

  constructor(private deps: SchedulerCoordinatorDeps) {}

  private bindEvent<T>(emitter: NodeJS.EventEmitter, event: string, handler: (...args: T[]) => void): void {
    emitter.on(event, handler);
    this.cleanups.push(() => emitter.removeListener(event, handler));
  }

  private async syncAllQuotasConcurrently(): Promise<void> {
    const { store, checkinService, modelQuotaService } = this.deps;
    const accounts = store.getAll();
    await Promise.all([
      checkinService.batchSyncStatus(accounts, store).catch(() => {}),
      modelQuotaService ? modelQuotaService.syncAccounts(accounts, store).catch(() => {}) : Promise.resolve()
    ]);
  }

  public start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    const { store, autoSwitcher, checkinScheduler, cooldownWatcher, modelQuotaService, usageTracker, tokenLedger } = this.deps;
    const cfg = vscode.workspace.getConfiguration('buddyRelay');

    checkinScheduler.setLeaderCheck(() => tryClaimSchedulerLeader());
    autoSwitcher.setTokenRefreshLeaderCheck(() => tryClaimSchedulerLeader());

    this.bindEvent<RotationEvent>(autoSwitcher, 'rotation', (ev) => {
      if (ev?.toUid) acquireLock(ev.toUid);
      if (vscode.workspace.getConfiguration('buddyRelay').get<boolean>('autoSwitch.notifyOnSwitch', true)) {
        const reason = ev.reason === 'rate_limited_429'
          ? t('msg.rotate429')
          : ev.reason === 'quota_exhausted'
            ? t('msg.rotateQuota')
            : ev.reason === 'token_expired'
              ? t('msg.rotateExpired')
              : t('msg.rotateSchedule');
        this.deps.onNotify('success', t('msg.autoRotated', reason, formatAccountLabel(ev.targetAccount, store.getPrivacyMode?.() ?? false)));
      }
      this.deps.onStateUpdated();
    });
    const throttledPrompt = (fn: () => Promise<void>) => {
      const now = Date.now();
      if (now - this.lastAutoRestartHintAt >= 600_000) { this.lastAutoRestartHintAt = now; void fn(); }
    };
    this.bindEvent(autoSwitcher, 'needs_restart', () => throttledPrompt(() => this.deps.onPromptRestart()));
    this.bindEvent<any>(autoSwitcher, 'needs_elevation', (ev) => {
      if (ev?.res?.elevationPlan) throttledPrompt(() => this.deps.onPromptElevation(ev.res.elevationPlan, ev.targetAccount));
    });
    this.bindEvent<any>(autoSwitcher, 'rotation_failed', (ev) => {
      const msg = ev?.res?.message || t('err.unknownError');
      console.warn(`[BuddyRelay][AutoSwitch] 自动切号未生效: ${msg}`);
      this.deps.onNotify('error', t('msg.switchFailed', msg), ev?.res?.detail);
    });

    this.bindEvent(cooldownWatcher, 'change', () => this.deps.onStateUpdated());
    if (modelQuotaService) this.bindEvent(modelQuotaService, 'change', () => this.deps.onStateUpdated());
    this.bindEvent<{ uid: string; model: string; resetAt: number }>(cooldownWatcher, 'rateLimit', (ev) => {
      void autoSwitcher.handlePassiveRateLimit(ev.uid, ev.model, ev.resetAt);
    });
    this.bindEvent<{ uid: string }>(cooldownWatcher, 'authExpired', (ev) => {
      void autoSwitcher.handlePassiveAuthExpired(ev.uid).finally(() => { if (!this.disposed) this.deps.onStateUpdated(); });
    });
    this.bindEvent(cooldownWatcher, 'usageLog', () => {
      if (!tokenLedger || this.disposed) return;
      if (this.tokenRefreshTimer) clearTimeout(this.tokenRefreshTimer);
      this.tokenRefreshTimer = setTimeout(() => {
        this.tokenRefreshTimer = null;
        if (!this.disposed) void tokenLedger.getSummary(true).then(() => { if (!this.disposed) this.deps.onStateUpdated(); }).catch(() => {});
      }, 800);
    });
    this.bindEvent<{ uid?: string; reason?: string }>(cooldownWatcher, 'quotaHint', (ev) => {
      if (!modelQuotaService || this.disposed) return;
      const active = store.getActive();
      if (!active || active.status === 'disabled' || (ev?.uid && ev.uid !== active.uid)) return;
      const isUrgent = ev?.reason === 'execute_error' || ev?.reason === 'rate_limit_6004' || ev?.reason === 'rate_limit_hit';
      if (!isUrgent && Date.now() - (this.lastModelQuotaHintSync.get(active.id) || 0) < 30_000) return;
      if (this.modelQuotaHintTimer) clearTimeout(this.modelQuotaHintTimer);
      this.modelQuotaHintTimer = setTimeout(() => {
        this.modelQuotaHintTimer = null;
        const target = !this.disposed ? store.getActive() : null;
        if (!target || target.status === 'disabled') return;
        this.lastModelQuotaHintSync.set(target.id, Date.now());
        void modelQuotaService.syncAccount(target, store, { force: isUrgent }).then((res) => { if (!this.disposed && (res.ok || res.unauthorized)) this.deps.onStateUpdated(); }).catch(() => {});
      }, isUrgent ? 1000 : 1500);
    });
    cooldownWatcher.start();
    this.hostTokenSyncWatcher = new HostTokenSyncWatcher(store, {}, () => {
      if (!this.disposed) this.deps.onStateUpdated();
    });
    this.hostTokenSyncWatcher.start();

    if (tokenLedger) {
      this.startupTimers.push(setTimeout(() => {
        if (!this.disposed) void tokenLedger.getSummary(false).then(() => { if (!this.disposed) this.deps.onStateUpdated(); }).catch(() => {});
      }, 1200));
    }

    checkinScheduler.onScheduleSummary((success, total, awarded) => {
      this.deps.onNotify('success', t('msg.scheduledCheckinDone', success, total, awarded));
      if (awarded > 0) {
        usageTracker.recordAction({ type: 'reward', accountId: 'batch', accountName: t('act.scheduler'), deltaCredits: awarded, title: t('act.scheduledCheckin'), detail: t('act.scheduledCheckinDetail', success, total, awarded) });
      }
      this.deps.onStateUpdated();
      if (vscode.workspace.getConfiguration('buddyRelay').get<boolean>('growthTasks.autoAfterCheckin', true)) this.deps.onRequestTaskRunAuto().catch(() => {});
    });
    if (cfg.get<boolean>('autoCheckin', true)) checkinScheduler.start();

    if (store.count() > 0) {
      this.startupTimers.push(setTimeout(async () => {
        if (this.disposed || !tryClaimSchedulerLeader()) return;
        await this.syncAllQuotasConcurrently();
        if (!this.disposed) this.deps.onStateUpdated();
      }, 2000));
    }
    if (cfg.get<boolean>('autoCheckin', true) && cfg.get<boolean>('autoCheckin.startupMakeup', true)) {
      this.startupTimers.push(setTimeout(() => { if (!this.disposed && tryClaimSchedulerLeader()) void this.performDailyCheckinIfNeeded(); }, 5000));
    }
    if (vscode.workspace.getConfiguration('buddyRelay.update').get<boolean>('autoCheck', true)) {
      this.startupTimers.push(setTimeout(() => { if (!this.disposed && tryClaimSchedulerLeader()) checkForUpdates(true).catch(() => {}); }, 8000));
    }

    this.checkinTimer = setInterval(() => {
      const c = vscode.workspace.getConfiguration('buddyRelay');
      if (c.get<boolean>('autoCheckin', true) && c.get<boolean>('autoCheckin.startupMakeup', true) && tryClaimSchedulerLeader()) void this.performDailyCheckinIfNeeded();
    }, 4 * 3600_000);

    this.syncQuotaGuardState();
    autoSwitcher.startMonitor(60_000);
    this.rebuildQuotaRefreshTimer();
  }

  public onConfigurationChanged(e: vscode.ConfigurationChangeEvent): void {
    if (this.disposed) return;
    if (e.affectsConfiguration('buddyRelay.refreshIntervalMinutes')) this.rebuildQuotaRefreshTimer();
    if (e.affectsConfiguration('buddyRelay.autoCheckin')) {
      if (vscode.workspace.getConfiguration('buddyRelay').get<boolean>('autoCheckin', true)) this.deps.checkinScheduler.start();
      else this.deps.checkinScheduler.stop();
    }
    if (e.affectsConfiguration('buddyRelay.autoSwitch')) {
      this.syncQuotaGuardState();
      this.deps.autoSwitcher.getEffectiveStrategy();
      this.deps.onStateUpdated();
    }
  }

  private syncQuotaGuardState(): void {
    const getCfg = () => {
      const cfg = vscode.workspace.getConfiguration('buddyRelay');
      if (!cfg.get<boolean>('autoSwitch.enabled', true)) return null;
      return {
        enabled: true,
        thresholdPercent: Math.max(0, Math.min(90, cfg.get<number>('autoSwitch.quotaThresholdPercent', 10))),
        cooldownMinutes: Math.max(1, cfg.get<number>('autoSwitch.cooldownMinutes', 5))
      };
    };
    if (vscode.workspace.getConfiguration('buddyRelay').get<boolean>('autoSwitch.enabled', true)) this.deps.autoSwitcher.startQuotaGuard(getCfg);
    else this.deps.autoSwitcher.stopQuotaGuard();
  }

  private rebuildQuotaRefreshTimer(): void {
    if (this.quotaRefreshTimer) { clearInterval(this.quotaRefreshTimer); this.quotaRefreshTimer = null; }
    const refreshMinutes = Math.max(5, vscode.workspace.getConfiguration('buddyRelay').get<number>('refreshIntervalMinutes', 15));
    this.quotaRefreshTimer = setInterval(async () => {
      if (this.disposed || !tryClaimSchedulerLeader()) return;
      try {
        await this.syncAllQuotasConcurrently();
        const active = this.deps.store.getActive();
        if (active?.totalCredits !== undefined) this.deps.usageTracker.recordSnapshot(active, active.totalCredits, t('ut.snapshotSource'));
        this.deps.onStateUpdated();
      } catch { /* ignore */ }
    }, refreshMinutes * 60_000);
  }

  private async performDailyCheckinIfNeeded(): Promise<void> {
    const { store, checkinService } = this.deps;
    const today = todayCN();
    const needCheckin = store.getAll().filter((acc) =>
      acc.status !== 'disabled' && acc.status !== 'expired' && !isEnterpriseAccount(acc) && isCnAccount(acc.domain) && (!acc.todayCheckedIn || acc.lastCheckinDate !== today)
    );
    if (needCheckin.length === 0) return;
    try {
      const report = await checkinService.batchCheckin(needCheckin, store);
      if (report.successCount > 0) this.deps.onStateUpdated();
    } catch (err: any) { console.warn(`[BuddyRelay] 定时自动签到异常: ${err.message}`); }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.startupTimers) clearTimeout(timer);
    this.startupTimers = [];
    for (const tmr of [this.checkinTimer, this.quotaRefreshTimer]) if (tmr) clearInterval(tmr);
    for (const tmr of [this.tokenRefreshTimer, this.modelQuotaHintTimer]) if (tmr) clearTimeout(tmr);
    this.checkinTimer = this.quotaRefreshTimer = this.tokenRefreshTimer = this.modelQuotaHintTimer = null;
    this.deps.checkinScheduler.setLeaderCheck(null);
    this.deps.checkinScheduler.stop();
    this.deps.autoSwitcher.setTokenRefreshLeaderCheck(null);
    this.deps.autoSwitcher.stopMonitor();
    this.deps.cooldownWatcher.stop();
    this.hostTokenSyncWatcher?.dispose();
    this.hostTokenSyncWatcher = null;
    for (const cleanup of this.cleanups) cleanup();
    this.cleanups = [];
    try { releaseSchedulerLeader(); } catch { /* ignore */ }
  }
}
