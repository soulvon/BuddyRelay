import * as vscode from 'vscode';
import { AccountStore, CodeBuddyAccount, maskName, maskUid, resolveAccountDisplayName } from './accountStore';
import { SeamlessSwitcher, ElevationPlan } from './seamlessSwitcher';
import { t } from './i18n';
import { detectHostEdition } from './host';
import { isTodayCheckedIn } from './checkinService';
import { showFailureWithActions } from './diagnostics';
import { UsageTracker } from './usageTracker';
import { loadCooldownEvents } from './cooldownLogWatcher';
import {
  resolveAccountModelQuotaMeta,
  resolveAccountModelStatuses,
  resolveAccountTrackedFreeModels
} from './modelQuotaService';
import { acquireLock, getOtherLockedUids } from './accountLock';
import { formatAccountLabel } from './importExportService';
import { TokenLedger } from './tokenLedger';

interface AccountQuickPickItem extends vscode.QuickPickItem {
  actionType: 'account' | 'action';
  account?: CodeBuddyAccount;
  actionId?: string;
}

function fmtNum(n: any): string {
  const v = Number(n || 0);
  return Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100);
}

function fmtCooldownTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtCompactTok(n: number): string {
  const v = Number(n || 0);
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtUsd(n: number): string {
  const v = Number(n || 0);
  if (v <= 0) return '$0.00';
  if (v < 0.01) return '<$0.01';
  if (v < 100) return `$${v.toFixed(2)}`;
  return `$${v.toFixed(1)}`;
}

/**
 * BuddyRelay 左下角常驻状态栏管理器
 * 遵循克制扁平、自然中文原则，展示当前账号名称与额度积分，点击唤起切号下拉菜单
 */
export class StatusBarManager implements vscode.Disposable {
  private statusBarItem: vscode.StatusBarItem;
  private store: AccountStore;
  private switcher: SeamlessSwitcher;
  private restartPrompt: () => Promise<void>;
  private elevationPrompt?: (plan: ElevationPlan, account: CodeBuddyAccount) => Promise<void>;
  private usageTracker?: UsageTracker;
  private tokenLedger?: TokenLedger;
  private disposables: vscode.Disposable[] = [];

  constructor(
    store: AccountStore,
    switcher: SeamlessSwitcher,
    restartPrompt: () => Promise<void>,
    usageTracker?: UsageTracker,
    elevationPrompt?: (plan: ElevationPlan, account: CodeBuddyAccount) => Promise<void>,
    tokenLedger?: TokenLedger
  ) {
    this.store = store;
    this.switcher = switcher;
    this.restartPrompt = restartPrompt;
    this.usageTracker = usageTracker;
    this.elevationPrompt = elevationPrompt;
    this.tokenLedger = tokenLedger;

    // 右下角常驻 (vscode.StatusBarAlignment.Right, 优先级 100)
    this.statusBarItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      100
    );
    this.statusBarItem.command = 'buddy-relay.showAccountQuickPick';

    // 监听号池状态与今日统计变化自动更新
    const storeChangeListener = () => this.update();
    this.store.on('change', storeChangeListener);
    this.store.on('privacyChange', storeChangeListener);
    const unsubUsage = this.usageTracker?.onChange(storeChangeListener);
    this.disposables.push({
      dispose: () => {
        this.store.removeListener('change', storeChangeListener);
        this.store.removeListener('privacyChange', storeChangeListener);
        unsubUsage?.();
      }
    });

    this.update();
    this.statusBarItem.show();
  }

  /**
   * 刷新状态栏文本与悬浮提示
   */
  public update(): void {
    const active = this.store.getActive();
    const isPrivacy = this.store.getPrivacyMode();

    if (!active) {
      this.statusBarItem.text = `🪙 Buddy: ${t('status.notLoggedIn')}`;
      const emptyMd = new vscode.MarkdownString(t('status.tooltipNone'));
      emptyMd.supportThemeIcons = true;
      this.statusBarItem.tooltip = emptyMd;
      this.statusBarItem.backgroundColor = undefined;
      return;
    }

    const rawName = resolveAccountDisplayName(active) || t('status.unnamedAccount');
    const name = isPrivacy ? maskName(rawName) : rawName;
    const creditsText = active.quotaUnlimited
      ? t('status.unlimited')
      : typeof active.totalCredits === 'number'
        ? t('status.creditsUnit', fmtNum(active.totalCredits))
        : active.paymentType === 'free'
        ? t('status.freePlan')
        : t('status.ready');

    if (active.status === 'rate_limited') {
      this.statusBarItem.text = `$(warning) Buddy: ${name} (${t('status.rateLimited')})`;
      this.statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else {
      this.statusBarItem.text = `🪙 Buddy: ${name} (${creditsText})`;
      this.statusBarItem.backgroundColor = undefined;
    }

    const md = new vscode.MarkdownString();
    md.isTrusted = true;
    md.supportThemeIcons = true;

    const summary = this.usageTracker?.getDailySummary();
    const todayConsumed = summary?.perAccountConsumed[active.id] ?? 0;
    const todayGrants = summary?.perAccountGrants[active.id] ?? 0;

    let cooldownText = t('cooldown.normal');
    try {
      const cdFile = loadCooldownEvents();
      const nowMs = Date.now();
      const statuses = resolveAccountModelStatuses(cdFile, active.uid, nowMs, active.enterpriseId);
      if (statuses.length > 0) {
        cooldownText = statuses
          .map((item) => {
            let stateText: string;
            if (item.status === 'exhausted') {
              stateText = item.resetAt > 0
                ? t('cooldown.until', fmtCooldownTime(item.resetAt))
                : t('cooldown.exhaustedNoTime');
            } else {
              stateText = item.resetAt > 0
                ? t('cooldown.remainWithReset', item.remainPercent, fmtCooldownTime(item.resetAt))
                : t('cooldown.remainOnly', item.remainPercent);
            }
            return t('status.tooltipModelCooldownItem', item.displayName, stateText);
          })
          .join('、');
      } else {
        const meta = resolveAccountModelQuotaMeta(cdFile, active.uid, active.enterpriseId);
        const tracked = resolveAccountTrackedFreeModels(cdFile, active.uid, nowMs, active.enterpriseId);
        if (meta && !meta.unsupported && meta.error && tracked.length === 0) {
          cooldownText = t('cooldown.syncErrorDetail', meta.error);
        } else if (tracked.length === 1) {
          cooldownText = `${t('cooldown.freeFullOne', tracked[0].displayName)} (${t('cooldown.freeFullTag')})`;
        } else if (tracked.length > 1) {
          cooldownText = `${t('cooldown.freeFullMany', tracked.length)} (${tracked.map((m) => m.displayName).join(' / ')})`;
        }
      }
    } catch {
      cooldownText = t('cooldown.readError');
    }

    md.appendMarkdown(t('status.tooltipHeader', isPrivacy ? t('status.privacyOn') : ''));
    md.appendMarkdown(t('status.tooltipAccount', name));
    const originRaw = active.nickname || active.email || '';
    const customTrimmed = active.displayName ? active.displayName.trim() : '';
    if (customTrimmed && originRaw && customTrimmed !== originRaw) {
      md.appendMarkdown(t('status.tooltipOriginAccount', isPrivacy ? maskName(originRaw) : originRaw));
    }
    if (active.enterpriseName) {
      md.appendMarkdown(t('status.tooltipEnterprise', isPrivacy ? maskName(active.enterpriseName) : active.enterpriseName));
    }
    md.appendMarkdown(t('status.tooltipUid', isPrivacy ? maskUid(active.uid) : active.uid));
    md.appendMarkdown(t(
      'status.tooltipCredits',
      active.quotaUnlimited
        ? t('status.unlimited')
        : typeof active.totalCredits === 'number'
          ? t('status.creditsReady', fmtNum(active.totalCredits))
          : t('status.ready')
    ));
    md.appendMarkdown(t('status.tooltipTodayStats', fmtNum(todayConsumed), fmtNum(todayGrants)));
    const accTok = this.tokenLedger?.getCachedSummary()?.perAccount[active.uid];
    if (accTok && accTok.totalTokens > 0) {
      md.appendMarkdown(t(
        'status.tooltipTokens',
        `${fmtCompactTok(accTok.todayTokens)} tok`,
        fmtUsd(accTok.todayCostUsd),
        `${fmtCompactTok(accTok.totalTokens)} tok`
      ));
    }
    md.appendMarkdown(t('status.tooltipCheckin', isTodayCheckedIn(active) ? t('status.checked') : t('status.unchecked'), active.checkinStreak || 0));
    md.appendMarkdown(t('status.tooltipModelCooldown', cooldownText));
    md.appendMarkdown('---\n\n');
    md.appendMarkdown(`$(arrow-swap) ${t('status.tooltipClick')}`);

    this.statusBarItem.tooltip = md;
  }

  /**
   * 弹出 QuickPick 快速切号下拉菜单
   */
  public async showQuickPick(): Promise<void> {
    const accounts = this.store.getAll();
    const isPrivacy = this.store.getPrivacyMode();
    const isCnHost = detectHostEdition() === 'cn';
    const otherLocked = getOtherLockedUids();

    const items: AccountQuickPickItem[] = [];

    if (accounts.length > 0) {
      for (const acc of accounts) {
        const isActive = acc.status === 'active';
        const isLockedElsewhere = !isActive && otherLocked.has(acc.uid);
        const rawName = resolveAccountDisplayName(acc);
        const labelName = isPrivacy ? maskName(rawName) : rawName;
        const originRaw = acc.nickname || acc.email || '';
        const customTrimmed = acc.displayName ? acc.displayName.trim() : '';
        const originDisplay = customTrimmed && originRaw && customTrimmed !== originRaw
          ? (isPrivacy ? maskName(originRaw) : originRaw)
          : '';
        const displayUid = isPrivacy ? maskUid(acc.uid) : `${acc.uid.slice(0, 8)}...`;
        const icon = isActive
          ? '$(check)'
          : acc.status === 'rate_limited'
          ? '$(watch)'
          : acc.status === 'expired'
          ? '$(error)'
          : '$(account)';

        const statusLabel =
          acc.status === 'active'
            ? t('qp.statusActive')
            : acc.status === 'rate_limited'
            ? t('status.rateLimited')
            : acc.status === 'idle'
            ? t('status.ready')
            : acc.status;

        const creditsStr =
          typeof acc.totalCredits === 'number'
            ? t('qp.creditsUnit', fmtNum(acc.totalCredits))
            : acc.paymentType || t('qp.free');

        const streakDetail = t('qp.detailStreak', displayUid, acc.checkinStreak || 0, isTodayCheckedIn(acc) ? t('qp.checkedToday') : t('qp.notCheckedToday'));
        items.push({
          label: `${icon} ${labelName}`,
          description: `[${statusLabel}] ${creditsStr}${isLockedElsewhere ? t('qp.lockedElsewhere') : ''}`,
          detail: originDisplay ? `${originDisplay} | ${streakDetail}` : streakDetail,
          actionType: 'account',
          account: acc
        });
      }
    }

    // 分隔线与快捷操作
    items.push({
      label: t('qp.quickActions'),
      kind: vscode.QuickPickItemKind.Separator,
      actionType: 'action'
    });

    items.push({
      label: isPrivacy ? `$(eye-closed) ${t('qp.privacyExit')}` : `$(eye) ${t('qp.privacyEnter')}`,
      description: isPrivacy ? t('qp.privacyExitDesc') : t('qp.privacyEnterDesc'),
      detail: t('qp.privacyDetail'),
      actionType: 'action',
      actionId: 'togglePrivacy'
    });

    items.push({
      label: `$(add) ${t('qp.addOAuth')}`,
      description: t('qp.addOAuthDesc'),
      detail: t('qp.addOAuthDetail'),
      actionType: 'action',
      actionId: 'addOAuth'
    });

    items.push({
      label: `$(cloud-download) ${t('qp.importCockpit')}`,
      description: t('qp.importCockpitDesc'),
      detail: t('qp.importCockpitDetail'),
      actionType: 'action',
      actionId: 'importCockpit'
    });

    // 签到为国内版 (codebuddy.cn) 专属活动, 国际宿主下不出现
    if (isCnHost) {
      items.push({
        label: `$(check-all) ${t('qp.batchCheckin')}`,
        description: t('qp.batchCheckinDesc'),
        detail: t('qp.batchCheckinDetail'),
        actionType: 'action',
        actionId: 'batchCheckin'
      });
    }

    items.push({
      label: `$(refresh) ${t('qp.refresh')}`,
      description: t('qp.refreshDesc'),
      detail: t('qp.refreshDetail'),
      actionType: 'action',
      actionId: 'refresh'
    });

    const selected = await vscode.window.showQuickPick(items, {
      title: t('qp.title'),
      placeHolder: t('qp.placeholder'),
      matchOnDescription: true,
      matchOnDetail: true
    });

    if (!selected) {
      return;
    }

    if (selected.actionType === 'account' && selected.account) {
      await this.handleSwitch(selected.account);
    } else if (selected.actionType === 'action' && selected.actionId) {
      switch (selected.actionId) {
        case 'togglePrivacy':
          await this.store.setPrivacyMode(!isPrivacy);
          vscode.window.showInformationMessage(!isPrivacy ? t('qp.privacyEnabled') : t('qp.privacyDisabled'));
          break;
        case 'addOAuth':
          await vscode.commands.executeCommand('buddy-relay.addAccountOAuth');
          break;
        case 'importCockpit':
          await vscode.commands.executeCommand('buddy-relay.importCockpit');
          break;
        case 'batchCheckin':
          await vscode.commands.executeCommand('buddy-relay.checkin');
          break;
        case 'refresh':
          await vscode.commands.executeCommand('buddy-relay.refreshStatus');
          break;
      }
    }
  }

  /**
   * 执行账号热切并反馈进度
   */
  private async handleSwitch(target: CodeBuddyAccount): Promise<void> {
    const label = formatAccountLabel(target, this.store.getPrivacyMode());
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: t('msg.switchingTo', label),
        cancellable: false
      },
      async (progress) => {
        progress.report({ message: t('msg.progressPatch') });
        const res = await this.switcher.switchAccount(target, this.store);
        if (res.needsElevation && res.elevationPlan) {
          if (this.elevationPrompt) {
            await this.elevationPrompt(res.elevationPlan, target);
          } else {
            await showFailureWithActions(t('msg.switchFailed', res.message), res.detail);
          }
          return;
        }
        if (res.needsFullRestart) {
          await this.restartPrompt();
          return;
        }
        if (res.success) {
          acquireLock(target.uid);
          this.update();
          vscode.window.showInformationMessage(t('msg.switched', label));
        } else {
          await showFailureWithActions(t('msg.switchFailed', res.message), res.detail);
        }
      }
    );
  }

  public dispose(): void {
    this.statusBarItem.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables = [];
  }
}
