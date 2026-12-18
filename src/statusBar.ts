import * as vscode from 'vscode';
import { AccountStore, CodeBuddyAccount, maskName, maskUid, resolveAccountDisplayName } from './accountStore';
import { SeamlessSwitcher, ElevationPlan } from './seamlessSwitcher';
import { t } from './i18n';
import { detectHostEdition } from './host';
import { isTodayCheckedIn } from './checkinService';
import { showFailureWithActions } from './diagnostics';
import { UsageTracker } from './usageTracker';
import { loadCooldownEvents } from './cooldownLogWatcher';
import { resolveAccountModelQuotaMeta, resolveAccountModelStatuses, resolveAccountTrackedFreeModels } from './modelQuotaService';
import { acquireLock, getOtherLockedUids } from './accountLock';
import { formatAccountLabel } from './importExportService';
import { TokenLedger } from './tokenLedger';

interface AccountQuickPickItem extends vscode.QuickPickItem {
  actionType: 'account' | 'action';
  account?: CodeBuddyAccount;
  actionId?: string;
}

const fmtNum = (n: any): string => { const v = Number(n || 0); return Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100); };
const fmtCooldownTime = (ts: number): string => {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fmtCompactTok = (n: number): string => {
  const v = Number(n || 0);
  return v >= 1e9 ? `${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : String(Math.round(v));
};
const fmtUsd = (n: number): string => {
  const v = Number(n || 0);
  return v <= 0 ? '$0.00' : v < 0.01 ? '<$0.01' : v < 100 ? `$${v.toFixed(2)}` : `$${v.toFixed(1)}`;
};

const QUICK_ACTION_COMMANDS: Record<string, string> = {
  addOAuth: 'buddy-relay.addAccountOAuth',
  importCockpit: 'buddy-relay.importCockpit',
  batchCheckin: 'buddy-relay.checkin',
  refresh: 'buddy-relay.refreshStatus'
};

/** BuddyRelay 右下角常驻状态栏管理器 */
export class StatusBarManager implements vscode.Disposable {
  private statusBarItem: vscode.StatusBarItem;
  private disposables: vscode.Disposable[] = [];

  constructor(
    private store: AccountStore,
    private switcher: SeamlessSwitcher,
    private restartPrompt: () => Promise<void>,
    private usageTracker?: UsageTracker,
    private elevationPrompt?: (plan: ElevationPlan, account: CodeBuddyAccount) => Promise<void>,
    private tokenLedger?: TokenLedger
  ) {
    this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.statusBarItem.command = 'buddy-relay.showAccountQuickPick';

    const onChange = () => this.update();
    this.store.on('change', onChange);
    this.store.on('privacyChange', onChange);
    const unsubUsage = this.usageTracker?.onChange(onChange);
    this.disposables.push({
      dispose: () => {
        this.store.removeListener('change', onChange);
        this.store.removeListener('privacyChange', onChange);
        unsubUsage?.();
      }
    });
    this.update();
    this.statusBarItem.show();
  }

  private buildCooldownText(active: CodeBuddyAccount): string {
    try {
      const cdFile = loadCooldownEvents();
      const nowMs = Date.now();
      const statuses = resolveAccountModelStatuses(cdFile, active.uid, nowMs, active.enterpriseId);
      if (statuses.length > 0) {
        return statuses.map((item) => {
          const stateText = item.status === 'exhausted'
            ? (item.resetAt > 0 ? t('cooldown.until', fmtCooldownTime(item.resetAt)) : t('cooldown.exhaustedNoTime'))
            : (item.resetAt > 0 ? t('cooldown.remainWithReset', item.remainPercent, fmtCooldownTime(item.resetAt)) : t('cooldown.remainOnly', item.remainPercent));
          return t('status.tooltipModelCooldownItem', item.displayName, stateText);
        }).join('、');
      }
      const meta = resolveAccountModelQuotaMeta(cdFile, active.uid, active.enterpriseId);
      const tracked = resolveAccountTrackedFreeModels(cdFile, active.uid, nowMs, active.enterpriseId);
      if (meta && !meta.unsupported && meta.error && tracked.length === 0) return t('cooldown.syncErrorDetail', meta.error);
      if (tracked.length === 1) return `${t('cooldown.freeFullOne', tracked[0].displayName)} (${t('cooldown.freeFullTag')})`;
      if (tracked.length > 1) return `${t('cooldown.freeFullMany', tracked.length)} (${tracked.map((m) => m.displayName).join(' / ')})`;
      return t('cooldown.normal');
    } catch { return t('cooldown.readError'); }
  }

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
    const creditsText = active.quotaUnlimited ? t('status.unlimited')
      : typeof active.totalCredits === 'number' ? t('status.creditsUnit', fmtNum(active.totalCredits))
      : active.paymentType === 'free' ? t('status.freePlan') : t('status.ready');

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
    const originRaw = active.nickname || active.email || '';
    const customTrimmed = active.displayName ? active.displayName.trim() : '';

    md.appendMarkdown(t('status.tooltipHeader', isPrivacy ? t('status.privacyOn') : ''));
    md.appendMarkdown(t('status.tooltipAccount', name));
    if (customTrimmed && originRaw && customTrimmed !== originRaw) md.appendMarkdown(t('status.tooltipOriginAccount', isPrivacy ? maskName(originRaw) : originRaw));
    if (active.enterpriseName) md.appendMarkdown(t('status.tooltipEnterprise', isPrivacy ? maskName(active.enterpriseName) : active.enterpriseName));
    md.appendMarkdown(t('status.tooltipUid', isPrivacy ? maskUid(active.uid) : active.uid));
    md.appendMarkdown(t('status.tooltipCredits', active.quotaUnlimited ? t('status.unlimited') : typeof active.totalCredits === 'number' ? t('status.creditsReady', fmtNum(active.totalCredits)) : t('status.ready')));
    md.appendMarkdown(t('status.tooltipTodayStats', fmtNum(summary?.perAccountConsumed[active.id] ?? 0), fmtNum(summary?.perAccountGrants[active.id] ?? 0)));

    const accTok = this.tokenLedger?.getCachedSummary()?.perAccount[active.uid];
    if (accTok && accTok.totalTokens > 0) {
      md.appendMarkdown(t('status.tooltipTokens', `${fmtCompactTok(accTok.todayTokens)} tok`, fmtUsd(accTok.todayCostUsd), `${fmtCompactTok(accTok.totalTokens)} tok`));
    }
    md.appendMarkdown(t('status.tooltipCheckin', isTodayCheckedIn(active) ? t('status.checked') : t('status.unchecked'), active.checkinStreak || 0));
    md.appendMarkdown(t('status.tooltipModelCooldown', this.buildCooldownText(active)));
    md.appendMarkdown(`---\n\n$(arrow-swap) ${t('status.tooltipClick')}`);
    this.statusBarItem.tooltip = md;
  }

  public async showQuickPick(): Promise<void> {
    const accounts = this.store.getAll();
    const isPrivacy = this.store.getPrivacyMode();
    const otherLocked = getOtherLockedUids();

    const items: AccountQuickPickItem[] = accounts.map((acc) => {
      const isActive = acc.status === 'active';
      const rawName = resolveAccountDisplayName(acc);
      const labelName = isPrivacy ? maskName(rawName) : rawName;
      const originRaw = acc.nickname || acc.email || '';
      const customTrimmed = acc.displayName ? acc.displayName.trim() : '';
      const originDisplay = customTrimmed && originRaw && customTrimmed !== originRaw ? (isPrivacy ? maskName(originRaw) : originRaw) : '';
      const displayUid = isPrivacy ? maskUid(acc.uid) : `${acc.uid.slice(0, 8)}...`;
      const icon = isActive ? '$(check)' : acc.status === 'rate_limited' ? '$(watch)' : acc.status === 'expired' ? '$(error)' : '$(account)';
      const statusLabel = isActive ? t('qp.statusActive') : acc.status === 'rate_limited' ? t('status.rateLimited') : acc.status === 'idle' ? t('status.ready') : acc.status;
      const creditsStr = typeof acc.totalCredits === 'number' ? t('qp.creditsUnit', fmtNum(acc.totalCredits)) : acc.paymentType || t('qp.free');
      const streakDetail = t('qp.detailStreak', displayUid, acc.checkinStreak || 0, isTodayCheckedIn(acc) ? t('qp.checkedToday') : t('qp.notCheckedToday'));
      return {
        label: `${icon} ${labelName}`,
        description: `[${statusLabel}] ${creditsStr}${!isActive && otherLocked.has(acc.uid) ? t('qp.lockedElsewhere') : ''}`,
        detail: originDisplay ? `${originDisplay} | ${streakDetail}` : streakDetail,
        actionType: 'account', account: acc
      };
    });

    items.push(
      { label: t('qp.quickActions'), kind: vscode.QuickPickItemKind.Separator, actionType: 'action' },
      { label: isPrivacy ? `$(eye-closed) ${t('qp.privacyExit')}` : `$(eye) ${t('qp.privacyEnter')}`, description: isPrivacy ? t('qp.privacyExitDesc') : t('qp.privacyEnterDesc'), detail: t('qp.privacyDetail'), actionType: 'action', actionId: 'togglePrivacy' },
      { label: `$(add) ${t('qp.addOAuth')}`, description: t('qp.addOAuthDesc'), detail: t('qp.addOAuthDetail'), actionType: 'action', actionId: 'addOAuth' },
      { label: `$(cloud-download) ${t('qp.importCockpit')}`, description: t('qp.importCockpitDesc'), detail: t('qp.importCockpitDetail'), actionType: 'action', actionId: 'importCockpit' },
      ...(detectHostEdition() === 'cn' ? [{ label: `$(check-all) ${t('qp.batchCheckin')}`, description: t('qp.batchCheckinDesc'), detail: t('qp.batchCheckinDetail'), actionType: 'action' as const, actionId: 'batchCheckin' }] : []),
      { label: `$(refresh) ${t('qp.refresh')}`, description: t('qp.refreshDesc'), detail: t('qp.refreshDetail'), actionType: 'action', actionId: 'refresh' }
    );

    const selected = await vscode.window.showQuickPick(items, { title: t('qp.title'), placeHolder: t('qp.placeholder'), matchOnDescription: true, matchOnDetail: true });
    if (!selected) return;
    if (selected.actionType === 'account' && selected.account) {
      await this.handleSwitch(selected.account);
    } else if (selected.actionId === 'togglePrivacy') {
      await this.store.setPrivacyMode(!isPrivacy);
      vscode.window.showInformationMessage(!isPrivacy ? t('qp.privacyEnabled') : t('qp.privacyDisabled'));
    } else if (selected.actionId && QUICK_ACTION_COMMANDS[selected.actionId]) {
      await vscode.commands.executeCommand(QUICK_ACTION_COMMANDS[selected.actionId]);
    }
  }

  private async handleSwitch(target: CodeBuddyAccount): Promise<void> {
    const label = formatAccountLabel(target, this.store.getPrivacyMode());
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('msg.switchingTo', label), cancellable: false }, async (progress) => {
      progress.report({ message: t('msg.progressPatch') });
      const res = await this.switcher.switchAccount(target, this.store);
      if (res.needsElevation && res.elevationPlan) {
        if (this.elevationPrompt) await this.elevationPrompt(res.elevationPlan, target);
        else await showFailureWithActions(t('msg.switchFailed', res.message), res.detail);
      } else if (res.needsFullRestart) {
        await this.restartPrompt();
      } else if (res.success) {
        acquireLock(target.uid);
        this.update();
        vscode.window.showInformationMessage(t('msg.switched', label));
      } else {
        await showFailureWithActions(t('msg.switchFailed', res.message), res.detail);
      }
    });
  }

  public dispose(): void {
    this.statusBarItem.dispose();
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}
