import { CodeBuddyAccount } from './accountStore';
import { httpRequest, HttpMethod } from './httpClient';
import { t, getLang } from './i18n';
import { isCnAccount, mapWithConcurrency } from './domain';
import { getVscodeSafe } from './host';

const readAutoUseMakeupCardConfig = (): boolean =>
  Boolean(getVscodeSafe()?.workspace?.getConfiguration('buddyRelay')?.get('growthTasks.autoUseMakeupCard', true) ?? true);

export interface GrowthTask {
  taskCode: string; title: string; acceptStatus: string; claimed: boolean;
  locked: boolean; lockedHint?: string; current: number; target: number;
  manualOnly: boolean; validEnd?: string; source: 'desktop' | 'mp';
}

export interface TaskAutoReport {
  buddyAttempted: boolean; buddyAdopted: boolean; accepted: number; claimed: number;
  claimedCredits: number; claimedEnergy: number; travelClaimed: boolean; travelDeparted: boolean;
  travelLocation?: string; streakRedeemedCredits: number; madeUpDays: number; buddyBoxesOpened: number;
  newBuddyName?: string; lotteryDraws: number; inProgressTasks: number; makeupCardSkipped?: boolean;
  skipped: string[]; failures: string[];
}

export interface GrowthAssetSummary {
  travelState: 'idle' | 'traveling' | 'arrived' | 'unknown'; travelLocationName?: string;
  travelEtaHours?: number; travelExpectedCredits?: number; travelDailyLimit: boolean;
  streakDays: number; nextTier: string; nextTierRemaining: number;
  makeupCards: number; energyBalance: number; energyAffordableBoxes: number;
}

export interface AcceptResult { accepted: number; alreadyAccepted: number; failed: number; failures: string[]; }

const MANUAL_TASK_CODES = new Set<string>(['wb_wechat_oa_subscribe_task']);
const MP_HEADERS = { 'X-Client-Platform': 'miniprogram' };
const asInt = (v: any): number => { const n = parseInt(String(v ?? 0), 10); return Number.isNaN(n) ? 0 : n; };

/** Buddy 成长中心任务自动化服务（双源并发查询/报名 + 流水线并发执行） */
export class GrowthTaskService {
  private baseUrl: string;

  constructor(baseUrl: string = 'https://www.codebuddy.cn') {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private headers(account: CodeBuddyAccount, extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${account.accessToken}`,
      'X-User-Id': account.uid,
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) CodeBuddy/1.0.0',
      ...extra
    };
  }

  private api(account: CodeBuddyAccount, endpoint: string, method: HttpMethod = 'GET', body?: any, extra?: Record<string, string>, timeout: number = 10000) {
    return httpRequest<any>(`${this.baseUrl}${endpoint}`, { method, headers: this.headers(account, extra), body, timeout });
  }

  /** 读取账号成长中心资产全景 */
  public async getGrowthAssetSummary(account: CodeBuddyAccount): Promise<GrowthAssetSummary> {
    const summary: GrowthAssetSummary = {
      travelState: 'unknown', travelDailyLimit: false, streakDays: 0, nextTier: '7d',
      nextTierRemaining: 0, makeupCards: 0, energyBalance: 0, energyAffordableBoxes: 0
    };
    try {
      const [travelRes, streakRes, quotaRes] = await Promise.all([
        this.api(account, '/activity/growth/buddy/travel/status').catch(() => null),
        this.api(account, '/activity/growth/streak').catch(() => null),
        this.api(account, '/activity/growth/buddy/quota').catch(() => null)
      ]);
      const td = travelRes?.data?.data;
      if (td) {
        summary.travelState = td.state || 'idle';
        summary.travelLocationName = td.location?.name;
        summary.travelDailyLimit = Boolean(td.daily_limit_reached);
        summary.travelExpectedCredits = asInt(td.reward_credit);
        const serverNow = td.server_now || Math.round(Date.now() / 1000);
        if ((td.arrive_at || 0) > serverNow) summary.travelEtaHours = Math.round(((td.arrive_at - serverNow) / 3600) * 10) / 10;
      }
      const sd = streakRes?.data?.data;
      if (sd) {
        summary.streakDays = asInt(sd.streak?.days);
        summary.nextTier = sd.streak?.next_tier || '7d';
        summary.nextTierRemaining = asInt(sd.streak?.next_tier_remaining);
        summary.makeupCards = asInt(sd.makeup_cards?.balance ?? sd.makeup_cards);
      }
      const qd = quotaRes?.data?.data;
      if (qd) {
        summary.energyBalance = asInt(qd.balance);
        summary.energyAffordableBoxes = asInt(qd.affordable);
      }
    } catch { /* ignore */ }
    return summary;
  }

  /** 并发拉取桌面源 + 小程序源成长任务列表并按 task_code 去重（优先保留桌面源） */
  public async listTasks(account: CodeBuddyAccount, errors?: string[]): Promise<GrowthTask[]> {
    const merged = new Map<string, GrowthTask>();
    const collect = async (source: 'desktop' | 'mp') => {
      try {
        const res = await this.api(account, '/v2/activity/growth/tasks', 'GET', undefined, source === 'mp' ? MP_HEADERS : undefined, 15000);
        if (res.status === 200 && res.data?.code === 0) {
          for (const row of res.data?.data?.tasks || []) {
            if (!row || typeof row !== 'object') continue;
            const code = String(row.task_code || row.code || '').trim();
            if (!code) continue;
            const task: GrowthTask = {
              taskCode: code,
              title: String(row.title || row.task_title || row.task_name || code),
              acceptStatus: String(row.accept_status || ''),
              claimed: row.claimed === true || String(row.claimed).toLowerCase() === 'true',
              locked: row.locked === true,
              lockedHint: row.locked_hint || row.valid_start || undefined,
              current: asInt(row.progress?.current),
              target: asInt(row.progress?.target),
              manualOnly: MANUAL_TASK_CODES.has(code),
              validEnd: row.valid_end || undefined,
              source
            };
            const old = merged.get(code);
            if (!old || (old.source === 'mp' && source === 'desktop')) merged.set(code, task);
          }
        } else {
          errors?.push(`${source}: HTTP ${res.status} ${String(res.data?.msg || res.data?.code || '').trim()}`.trim());
        }
      } catch (err: any) { errors?.push(`${source}: ${err.message}`); }
    };
    await Promise.all([collect('desktop'), collect('mp')]);
    return Array.from(merged.values());
  }

  /** 双源并发批量报名：前置自动领养 first_buddy，按源分流并发提交并如实透出失败项 */
  public async acceptAll(account: CodeBuddyAccount, tasks: GrowthTask[]): Promise<AcceptResult> {
    const firstBuddy = tasks.find((tk) => tk.taskCode === 'first_buddy');
    if (firstBuddy && !firstBuddy.claimed && firstBuddy.acceptStatus !== 'claimed') {
      await this.adoptBuddyIfNeeded(account, tasks);
      tasks = await this.listTasks(account);
    }
    const todoTasks = tasks.filter((tk) => !tk.locked && !tk.manualOnly && tk.acceptStatus === 'not_accepted');
    if (todoTasks.length === 0) return { accepted: 0, alreadyAccepted: 0, failed: 0, failures: [] };

    let accepted = 0;
    let alreadyAccepted = 0;
    const failures: string[] = [];
    const sendBatch = async (codes: string[], isMp: boolean) => {
      if (codes.length === 0) return;
      try {
        const res = await this.api(account, '/v2/activity/growth/tasks/accept', 'POST', { task_codes: codes }, isMp ? MP_HEADERS : undefined, 20000);
        if (res.status === 200 && res.data?.code === 0) {
          for (const r of res.data?.data?.results || []) {
            if (r?.status === 'accepted') accepted++;
            else if (r?.status === 'already_accepted') alreadyAccepted++;
            else failures.push(`${r?.task_code || t('task.defaultName')}: ${r?.message || r?.status || t('err.acceptFailedShort')}`);
          }
        } else {
          failures.push(t('err.acceptApiError', res.status, res.data?.msg || t('err.unknownError')));
        }
      } catch (err: any) { failures.push(t('err.networkError', err.message)); }
    };

    await Promise.all([
      sendBatch(todoTasks.filter((tk) => tk.source !== 'mp').map((tk) => tk.taskCode), false),
      sendBatch(todoTasks.filter((tk) => tk.source === 'mp').map((tk) => tk.taskCode), true)
    ]);
    return { accepted, alreadyAccepted, failed: failures.length, failures };
  }

  /** 单个任务精准报名（自动补前置与跨源降级重试） */
  public async acceptSingleTask(
    account: CodeBuddyAccount, taskCode: string, preferredSource?: 'desktop' | 'mp'
  ): Promise<{ success: boolean; alreadyAccepted?: boolean; message: string }> {
    const code = String(taskCode || '').trim();
    if (!code || !account?.accessToken || !account?.uid) return { success: false, message: t('err.acceptFailedShort') };
    if (!isCnAccount(account.domain)) return { success: false, message: t('intl.cnOnlyDetail') };

    let source: 'desktop' | 'mp' = preferredSource || 'desktop';
    let cachedTasks: GrowthTask[] | null = null;
    if (!preferredSource) {
      try {
        cachedTasks = await this.listTasks(account);
        const found = cachedTasks.find((x) => x.taskCode === code);
        if (found) {
          if (found.manualOnly) return { success: false, message: found.title + t('task.wechatOnly') };
          if (found.locked) return { success: false, message: found.title + t('task.lockedSuffix') };
          if (found.claimed || ['accepted', 'in_progress', 'claimed', 'completed'].includes(found.acceptStatus)) {
            return { success: true, alreadyAccepted: true, message: t('msg.nothingToAccept') };
          }
          source = found.source;
        }
        const firstBuddy = cachedTasks.find((x) => x.taskCode === 'first_buddy');
        if (firstBuddy && !firstBuddy.claimed && firstBuddy.acceptStatus !== 'claimed') {
          const buddyRes = await this.adoptBuddyIfNeeded(account, cachedTasks);
          if (code === 'first_buddy' && buddyRes.adopted) return { success: true, message: t('act.buddyAdopted') };
        }
      } catch { /* 不阻塞单任务报名 */ }
    }

    const sendSingle = (src: 'desktop' | 'mp') =>
      this.api(account, '/v2/activity/growth/tasks/accept', 'POST', { task_codes: [code] }, src === 'mp' ? MP_HEADERS : undefined, 20000);
    const parseResp = (res: { status: number; data: any }) => {
      if (res.status === 200 && res.data?.code === 0) {
        const results: any[] = res.data?.data?.results || [];
        const item = results.find((r) => r?.task_code === code) || results[0];
        if (!item || item.status === 'accepted') return { ok: true, already: false, errMsg: '' };
        if (item.status === 'already_accepted') return { ok: true, already: true, errMsg: '' };
        return { ok: false, already: false, errMsg: String(item.message || item.status || t('err.acceptFailedShort')) };
      }
      return { ok: false, already: false, errMsg: t('err.acceptApiError', res.status, res.data?.msg || t('err.unknownError')) };
    };

    try {
      let parsed = parseResp(await sendSingle(source));
      if (!parsed.ok && !preferredSource && /not found|不存在/i.test(parsed.errMsg)) {
        source = source === 'desktop' ? 'mp' : 'desktop';
        parsed = parseResp(await sendSingle(source));
      }
      if (!parsed.ok && /first_buddy|prerequisite/i.test(parsed.errMsg)) {
        const adopt = await this.adoptBuddyIfNeeded(account, cachedTasks || (await this.listTasks(account).catch(() => [])));
        if (adopt.adopted) parsed = parseResp(await sendSingle(source));
      }
      return parsed.ok
        ? { success: true, alreadyAccepted: parsed.already, message: parsed.already ? t('msg.nothingToAccept') : t('msg.acceptedN', 1) }
        : { success: false, message: parsed.errMsg };
    } catch (err: any) {
      return { success: false, message: t('err.networkError', err?.message || String(err)) };
    }
  }

  /** 领取单个达标任务奖励（chat 域 400 自动降级 web 域） */
  public async claimTask(account: CodeBuddyAccount, taskCode: string): Promise<{ ok: boolean; credit: number; energy: number; already: boolean; detail?: string }> {
    const endpoint = `/activity/growth/tasks/${encodeURIComponent(taskCode)}/claim`;
    let res = await this.api(account, endpoint, 'POST', {}, undefined, 20000);
    if (res.status === 400) {
      res = await this.api(account, endpoint, 'POST', {}, { 'x-client-platform': 'web', Origin: this.baseUrl, Referer: `${this.baseUrl}/profile/growth-center` }, 20000);
    }
    const data = res.data?.data || {};
    const msg = String(res.data?.msg || '');
    const already = Boolean(data.already_claimed) || /已领取|已领过|already/i.test(msg);
    const ok = res.status === 200 && res.data?.code === 0;
    return {
      ok: ok || already, credit: asInt(data.credit), energy: asInt(data.energy), already,
      detail: ok ? undefined : `HTTP ${res.status} ${String(res.data?.msg || res.data?.code || '').trim()}`.trim()
    };
  }

  public isClaimable(task: GrowthTask): boolean {
    if (task.locked || task.claimed || task.acceptStatus === 'claimed') return false;
    return task.target > 0 ? task.current >= task.target : task.acceptStatus === 'completed';
  }

  public async adoptBuddyIfNeeded(account: CodeBuddyAccount, tasks: GrowthTask[]): Promise<{ attempted: boolean; adopted: boolean; credit: number; energy: number }> {
    const firstBuddy = tasks.find((tk) => tk.taskCode === 'first_buddy');
    if (!firstBuddy || firstBuddy.claimed || firstBuddy.acceptStatus === 'claimed') return { attempted: false, adopted: false, credit: 0, energy: 0 };
    try {
      await this.api(account, '/v2/activity/growth/buddy/agreement', 'POST', { agree: true }, undefined, 20000);
      const res = await this.api(account, '/v2/activity/growth/buddy/first', 'POST', {}, undefined, 20000);
      const data = res.data?.data || {};
      return { attempted: true, adopted: res.status === 200 && res.data?.code === 0, credit: asInt(data.credit), energy: asInt(data.energy) };
    } catch { return { attempted: true, adopted: false, credit: 0, energy: 0 }; }
  }

  public async departTravelIfNeeded(account: CodeBuddyAccount): Promise<{ attempted: boolean; departed: boolean; location?: string }> {
    try {
      const st = (await this.api(account, '/activity/growth/buddy/travel/status')).data?.data;
      if (st?.state === 'idle' && !st.daily_limit_reached) {
        const locs: any[] = (await this.api(account, '/activity/growth/buddy/travel/config')).data?.data?.locations || [];
        if (locs.length > 0) {
          const depRes = await this.api(account, '/activity/growth/buddy/travel/depart', 'POST', { location_id: locs[0].id }, undefined, 15000);
          if (depRes.status === 200 && depRes.data?.code === 0) return { attempted: true, departed: true, location: locs[0].name || t('js.defaultLocation') };
        }
      }
    } catch { /* ignore */ }
    return { attempted: false, departed: false };
  }

  public async redeemStreakIfNeeded(account: CodeBuddyAccount): Promise<number> {
    let gained = 0;
    try {
      const summaryRes = await this.api(account, '/activity/growth/redeem/summary');
      if (summaryRes.status === 200 && summaryRes.data?.code === 0) {
        const d = summaryRes.data?.data || {};
        for (const [tier, key, defCr] of [['7d', 'starter_status', 0], ['14d', 'advanced_status', 50], ['28d', 'legendary_status', 150]] as const) {
          if (d[key] && d[key] !== 'claimed' && d[key] !== 'locked') {
            const r = await this.api(account, '/activity/growth/redeem', 'POST', { tier, client_token: `redeem_${tier}_${Date.now()}` }, undefined, 15000);
            if (r.status === 200 && r.data?.code === 0) gained += asInt(r.data?.data?.credit_granted || r.data?.data?.credit || defCr);
          }
        }
      }
    } catch { /* ignore */ }
    return gained;
  }

  public async useMakeupCardsIfNeeded(account: CodeBuddyAccount): Promise<number> {
    let madeUp = 0;
    try {
      const streakRes = await this.api(account, '/activity/growth/streak');
      const cards = asInt(streakRes.data?.data?.makeup_cards?.balance ?? streakRes.data?.data?.makeup_cards);
      if (cards > 0) {
        const dates: any[] = (await this.api(account, '/activity/growth/heatmap')).data?.data?.heatmap || [];
        const broken = dates.filter((x) => x && x.score === 0 && x.is_current_month && x.is_past).map((x) => x.date);
        for (const d of broken.slice(0, Math.min(cards, 1))) {
          const uRes = await this.api(account, '/activity/growth/makeup-cards/use', 'POST', { target_date: d }, undefined, 15000);
          if (uRes.status === 200 && uRes.data?.code === 0) madeUp++;
        }
      }
    } catch { /* ignore */ }
    return madeUp;
  }

  public async openBuddyBoxIfNeeded(account: CodeBuddyAccount): Promise<{ opened: number; name?: string }> {
    try {
      if (asInt((await this.api(account, '/activity/growth/buddy/quota')).data?.data?.affordable) > 0) {
        const openRes = await this.api(account, '/activity/growth/buddy/open', 'POST', { count: 1, client_token: `box_${Date.now()}` }, undefined, 15000);
        if (openRes.status === 200 && openRes.data?.code === 0) {
          const r0 = (openRes.data?.data?.results || [])[0];
          return { opened: 1, name: r0?.template?.name || r0?.instance?.soul_desc || t('act.newBuddy') };
        }
      }
    } catch { /* ignore */ }
    return { opened: 0 };
  }

  /** 一键自动化流水线（互不依赖的活动子步骤并发执行） */
  public async runAutoComplete(account: CodeBuddyAccount, options?: { autoUseMakeupCard?: boolean }): Promise<TaskAutoReport> {
    const report: TaskAutoReport = {
      buddyAttempted: false, buddyAdopted: false, accepted: 0, claimed: 0, claimedCredits: 0, claimedEnergy: 0,
      travelClaimed: false, travelDeparted: false, streakRedeemedCredits: 0, madeUpDays: 0,
      buddyBoxesOpened: 0, lotteryDraws: 0, inProgressTasks: 0, skipped: [], failures: []
    };

    const firstScanErrors: string[] = [];
    let tasks = await this.listTasks(account, firstScanErrors);
    if (tasks.length === 0) { report.failures.push(t('task.noTaskList'), ...firstScanErrors); return report; }

    const buddy = await this.adoptBuddyIfNeeded(account, tasks);
    report.buddyAttempted = buddy.attempted;
    report.buddyAdopted = buddy.adopted;
    if (buddy.adopted) { report.claimedCredits += buddy.credit; report.claimedEnergy += buddy.energy; }

    const acceptRes = await this.acceptAll(account, tasks);
    report.accepted = acceptRes.accepted;
    if (acceptRes.failed > 0) report.failures.push(...acceptRes.failures);

    // 游历收成后再派遣，同时并发执行连登兑换、补登卡、开盲盒、抽奖
    const travelFlow = async () => {
      try {
        const travelRes = await this.api(account, '/activity/growth/buddy/travel/claim', 'POST', {});
        if (travelRes.status === 200 && travelRes.data?.code === 0) {
          report.travelClaimed = true;
          report.claimedCredits += asInt(travelRes.data?.data?.reward_credit);
          report.claimedEnergy += asInt(travelRes.data?.data?.reward_energy);
        }
      } catch { /* ignore */ }
      const depRes = await this.departTravelIfNeeded(account);
      report.travelDeparted = depRes.departed;
      report.travelLocation = depRes.location;
    };

    const lotteryFlow = async () => {
      try {
        if (asInt((await this.api(account, '/activity/growth/lottery/chances')).data?.data?.balance) > 0) {
          const drawRes = await this.api(account, '/activity/growth/lottery/draw', 'POST', { client_token: `draw_${Date.now()}` }, undefined, 15000);
          if (drawRes.status === 200 && drawRes.data?.code === 0) {
            report.lotteryDraws++;
            report.claimedCredits += asInt(drawRes.data?.data?.reward_credit || drawRes.data?.data?.credit);
            report.claimedEnergy += asInt(drawRes.data?.data?.reward_energy || drawRes.data?.data?.energy);
          }
        }
      } catch { /* ignore */ }
    };

    const shouldUseMakeupCard = options?.autoUseMakeupCard ?? readAutoUseMakeupCardConfig();
    const [, redeemGained, madeUp, boxRes] = await Promise.all([
      travelFlow(),
      this.redeemStreakIfNeeded(account),
      shouldUseMakeupCard ? this.useMakeupCardsIfNeeded(account) : Promise.resolve(-1),
      this.openBuddyBoxIfNeeded(account),
      lotteryFlow()
    ]);

    if (redeemGained > 0) { report.streakRedeemedCredits = redeemGained; report.claimedCredits += redeemGained; }
    if (madeUp >= 0) report.madeUpDays = madeUp;
    else {
      report.makeupCardSkipped = true;
      report.skipped.push(getLang() === 'en' ? 'Auto makeup card (disabled by setting)' : '自动补签卡（设置已关闭）');
    }
    report.buddyBoxesOpened = boxRes.opened;
    report.newBuddyName = boxRes.name;

    const refetchErrors: string[] = [];
    tasks = await this.listTasks(account, refetchErrors);
    if (tasks.length === 0 && refetchErrors.length > 0) report.failures.push(t('task.noTaskList'), ...refetchErrors);

    const claimables: GrowthTask[] = [];
    let inProgress = 0;
    for (const task of tasks) {
      if (task.manualOnly) report.skipped.push(task.title + t('task.wechatOnly'));
      else if (task.locked) report.skipped.push(task.title + t('task.lockedSuffix'));
      else if (this.isClaimable(task)) claimables.push(task);
      else if ((task.acceptStatus === 'accepted' || task.acceptStatus === 'in_progress') && !task.claimed) inProgress++;
    }
    report.inProgressTasks = inProgress;

    await mapWithConcurrency(claimables, 4, async (task) => {
      try {
        const r = await this.claimTask(account, task.taskCode);
        if (r.ok && !r.already) { report.claimed++; report.claimedCredits += r.credit; report.claimedEnergy += r.energy; }
        else if (!r.ok) report.failures.push(`${task.title}: ${r.detail || t('err.claimFailedShort')}`);
      } catch (e: any) { report.failures.push(`${task.title}: ${e.message}`); }
    });
    return report;
  }
}
