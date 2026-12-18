import { AccountStore, CodeBuddyAccount } from './accountStore';
import { CheckinService, todayCN } from './checkinService';
import { isCnAccount } from './domain';
import { getVscodeSafe } from './host';

/** 每日定时签到调度器（定点 HH:mm + 随机抖动 + 多账号间隔 + 失败重试） */
export class CheckinScheduler {
  private scheduleTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private active = false;
  private running = false;
  private retryCount = 0;
  private onSummary: ((success: number, total: number, awarded: number) => void) | null = null;
  private leaderCheck: (() => boolean) | null = null;

  constructor(private store: AccountStore, private checkinService: CheckinService) {}

  public setLeaderCheck(check: (() => boolean) | null): void { this.leaderCheck = check; }
  public onScheduleSummary(cb: (success: number, total: number, awarded: number) => void): void { this.onSummary = cb; }

  public start(): void {
    this.stop();
    this.active = true;
    const delayMs = this.computeNextRunDelayMs();
    if (delayMs === null) { this.active = false; return; }
    this.scheduleTimer = setTimeout(async () => {
      this.scheduleTimer = null;
      await this.runScheduledCheckin();
      if (this.active) this.start();
    }, delayMs);
  }

  public stop(): void {
    this.active = false;
    if (this.scheduleTimer) { clearTimeout(this.scheduleTimer); this.scheduleTimer = null; }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
  }

  private getConfig(): { dailyTime: string; jitterMinutes: number; perAccountDelaySeconds: number } | null {
    const cfg = getVscodeSafe()?.workspace?.getConfiguration('buddyRelay');
    if (!cfg || !cfg.get('autoCheckin', true)) return null;
    return {
      dailyTime: cfg.get('autoCheckin.dailyTime', '00:10'),
      jitterMinutes: Math.max(0, cfg.get('autoCheckin.randomJitterMinutes', 30)),
      perAccountDelaySeconds: Math.max(0, cfg.get('autoCheckin.perAccountDelaySeconds', 15))
    };
  }

  private computeNextRunDelayMs(): number | null {
    const cfg = this.getConfig();
    const m = cfg ? /^(\d{1,2}):(\d{2})$/.exec(cfg.dailyTime.trim()) : null;
    if (!cfg || !m) return null;
    const now = new Date();
    const target = new Date(now);
    const jitterMin = cfg.jitterMinutes > 0 ? Math.floor(Math.random() * cfg.jitterMinutes) : 0;
    target.setHours(Math.min(23, parseInt(m[1], 10)), Math.min(59, parseInt(m[2], 10)) + jitterMin, Math.floor(Math.random() * 60), 0);
    if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
    return target.getTime() - now.getTime();
  }

  public async runScheduledCheckin(): Promise<void> {
    if (this.running || (this.leaderCheck && !this.leaderCheck())) return;
    this.running = true;
    try {
      const cfg = this.getConfig();
      const today = todayCN();
      const pending = this.store.getAll().filter((acc: CodeBuddyAccount) =>
        acc.status !== 'disabled' && acc.status !== 'expired' && isCnAccount(acc.domain) && (!acc.todayCheckedIn || acc.lastCheckinDate !== today)
      );
      if (pending.length === 0) return;

      let success = 0, awarded = 0;
      const failed: CodeBuddyAccount[] = [];
      for (let i = 0; i < pending.length; i++) {
        try {
          const res = await this.checkinService.checkinAccount(pending[i], this.store);
          if (res.success) { success++; awarded += res.creditAwarded || 0; } else failed.push(pending[i]);
        } catch { failed.push(pending[i]); }
        if (i < pending.length - 1 && cfg && cfg.perAccountDelaySeconds > 0) {
          await new Promise((r) => setTimeout(r, Math.round(cfg.perAccountDelaySeconds * (0.3 + Math.random() * 0.7) * 1000)));
        }
      }
      if (success > 0 && this.onSummary) this.onSummary(success, pending.length, awarded);

      if (failed.length > 0 && this.retryCount < 3 && this.active) {
        this.retryCount++;
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => { this.retryTimer = null; if (this.active) void this.runScheduledCheckin(); }, 5 * this.retryCount * 60_000);
      } else {
        this.retryCount = 0;
      }
    } finally { this.running = false; }
  }
}
