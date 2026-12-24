import * as fs from 'fs';
import * as path from 'path';
import * as child_process from 'child_process';
import { PATHS, PATCH_V5 } from './constants';
import { atomicWriteJsonSync, readJsonFileSafe } from './atomicFile';
import { CodeBuddyAccount, AccountStore, resolveAccountDisplayName } from './accountStore';
import { extractEnterpriseInfo, isCnAccount } from './domain';
import { OAuthService, isAuthRefreshPermanentRejection } from './oauthService';
import { syncHostTokensToStore } from './hostTokenSync';
import { SessionHealer, normalizeLinkTarget } from './sessionHealer';
import { t } from './i18n';
import {
  PatchEngine, PatchCheckResult, ElevationPlan, ElevatedApplyResult, ElevateRunner, PatchApplyResult, SyntaxCheckResult
} from './patchEngine';

export {
  buildElevationArtifacts, ElevationPlan, PatchCheckResult, ElevatedApplyResult,
  ElevateRunResult, ElevateRunner, ElevationArtifacts, PatchApplyResult, SyntaxCheckResult, PatchEngine
} from './patchEngine';

export interface JunctionResult {
  success: boolean; masterPath: string; targetPath: string; alreadyExisted: boolean; message: string; error?: string;
}
export interface SwitchReceipt {
  verified: boolean; ok: boolean; skipped: boolean; legacyHost: boolean; notConsumed?: boolean; message: string;
}
export interface DoctorCheck { id: string; ok: boolean; detail: string; }
export type DoctorStatus = 'healthy' | 'needs_full_restart' | 'repaired_needs_full_restart' | 'needs_elevation' | 'main_missing' | 'repair_failed';
export interface DoctorReport { status: DoctorStatus; checks: DoctorCheck[]; message: string; elevationPlan?: ElevationPlan; }
export interface SwitchResult {
  success: boolean; account: CodeBuddyAccount; patchResult: PatchApplyResult; junctionResult: JunctionResult;
  receipt?: SwitchReceipt; needsFullRestart?: boolean; needsElevation?: boolean; elevationPlan?: ElevationPlan;
  message: string; error?: string; detail?: string;
}

const juncResult = (
  success: boolean, targetPath: string, masterPath: string, message: string, alreadyExisted: boolean = false, error?: string
): JunctionResult => ({ success, masterPath, targetPath, alreadyExisted, message, ...(error ? { error } : {}) });

const switchFail = (
  account: CodeBuddyAccount, patchResult: PatchApplyResult, junctionResult: JunctionResult, message: string, extra?: Partial<SwitchResult>
): SwitchResult => ({ success: false, account, patchResult, junctionResult, message, ...extra });

const PRE_SWITCH_REFRESH_WINDOW_MS = 10 * 60_000;
const VERIFIED_TOKEN_TTL_MS = 45_000;

const isAuthRefreshRejected = isAuthRefreshPermanentRejection;

/**
 * BuddyRelay 热切中枢与底层通信引擎
 * 专职切号串行编排、NTFS Junction 物理会话穿透映射、byok-switch.json 指令投递与回执闭环；
 * main.js 补丁注入、语法校验与提权引擎已抽离至 PatchEngine。
 */
export class SeamlessSwitcher {
  private customCmdPath?: string;
  private readonly healer: SessionHealer;
  private readonly patchEngine: PatchEngine;
  private oauthService?: OAuthService;
  private verifiedTokens = new Map<string, number>();
  private _switchQueue: Promise<unknown> = Promise.resolve();
  private _isSwitching: boolean = false;

  constructor(options?: {
    mainJsPath?: string; cmdPath?: string; healer?: SessionHealer;
    appRoot?: string; stagedPatchDir?: string; elevateRunner?: ElevateRunner;
    oauthService?: OAuthService;
  }) {
    this.customCmdPath = options?.cmdPath;
    this.healer = options?.healer || new SessionHealer();
    this.oauthService = options?.oauthService;
    this.patchEngine = new PatchEngine({
      mainJsPath: options?.mainJsPath, appRoot: options?.appRoot,
      stagedPatchDir: options?.stagedPatchDir, elevateRunner: options?.elevateRunner
    });
  }

  public setOAuthService(oauthService?: OAuthService): void { this.oauthService = oauthService; }
  public hasOAuthService(): boolean { return Boolean(this.oauthService); }
  public isSwitching(): boolean { return this._isSwitching; }

  public locateMainJs(): string | null { return this.patchEngine.locateMainJs(); }
  public checkPatch(targetPath?: string): PatchCheckResult { return this.patchEngine.checkPatch(targetPath); }
  public healPatch(targetPath?: string): PatchApplyResult { return this.patchEngine.healPatch(targetPath); }
  public restoreOriginal(targetPath?: string): PatchApplyResult { return this.patchEngine.restoreOriginal(targetPath); }
  public async applyElevatedPatch(plan: ElevationPlan): Promise<ElevatedApplyResult> { return this.patchEngine.applyElevatedPatch(plan); }

  /**
   * 委托 PatchEngine 使用 --check 验证 JS 语法：
   * 临时校验文件以 `tmp_${Date.now()}.js` 结尾，优先宿主 ELECTRON_RUN_AS_NODE 降级系统 node，
   * 错误信息经 checkRes.error 透传。
   */
  public validateSyntax(filePath: string): SyntaxCheckResult { return this.patchEngine.validateSyntax(filePath); }

  public async completeSwitchAfterElevation(
    plan: ElevationPlan, account?: CodeBuddyAccount, _store?: AccountStore
  ): Promise<ElevatedApplyResult & { switchReady?: boolean }> {
    const applied = await this.applyElevatedPatch(plan);
    if (!applied.success || !account) return applied;
    const jr = this.ensureJunction(account.uid);
    if (!jr.success) return { success: false, mainJsPath: plan.mainJsPath, message: jr.message, error: jr.error || 'JUNCTION_FAILED' };
    try { await this.writeSwitchCommand(account); }
    catch (err: any) { return { success: false, mainJsPath: plan.mainJsPath, message: t('sw.cmdWriteFailed', err.message), detail: err.message, error: 'CMD_WRITE_FAILED' }; }
    return { ...applied, switchReady: true };
  }

  private resolveUsableMasterPath(targetLink: string, masterUid?: string): { ok: true; masterPath: string } | { ok: false; earlyResult: JunctionResult } {
    let masterPath: string;
    if (masterUid) {
      masterPath = path.join(PATHS.EXTENSION_DATA_DIR, masterUid, 'CodeBuddyIDE', masterUid);
    } else {
      let master = this.healer.resolveMasterForSwitch();
      if (!master) {
        try { this.healer.heal(); } catch (err: any) { this.healer.log(`switch-time heal failed: ${err.message}`); }
        master = this.healer.resolveMasterForSwitch();
      }
      if (!master) return { ok: false, earlyResult: juncResult(true, targetLink, '', t('sw.junctionSkippedNoData')) };
      masterPath = master.masterPath;
    }
    let usable = false;
    try { const st = fs.lstatSync(masterPath); usable = st.isDirectory() && !st.isSymbolicLink() && fs.readdirSync(masterPath).length > 0; }
    catch { usable = false; }
    if (!usable) return { ok: false, earlyResult: juncResult(false, targetLink, masterPath, t('sw.masterSessionUnavailable'), false, 'MASTER_SESSION_DIR_MISSING') };
    return { ok: true, masterPath };
  }

  private prepareTargetLinkPath(targetLink: string, masterPath: string): JunctionResult | null {
    let isJunction = false;
    try { isJunction = fs.lstatSync(targetLink).isSymbolicLink(); } catch { isJunction = false; }
    if (isJunction) {
      let currentTarget = '';
      try { currentTarget = fs.readlinkSync(targetLink); } catch {}
      if (currentTarget && normalizeLinkTarget(path.resolve(path.dirname(targetLink), currentTarget)) === normalizeLinkTarget(path.resolve(masterPath))) {
        return juncResult(true, targetLink, masterPath, t('sw.junctionReady', targetLink, masterPath), true);
      }
      try {
        try { fs.unlinkSync(targetLink); } catch { fs.rmdirSync(targetLink); }
        this.healer.log(`drop stale link ${targetLink} (was -> ${currentTarget})`);
        return null;
      } catch (err: any) { return juncResult(false, targetLink, masterPath, t('sw.symlinkFailed', err.message), true, err.message); }
    }

    if (!fs.existsSync(targetLink)) return null;
    let targetStat: fs.Stats | null = null;
    try { targetStat = fs.lstatSync(targetLink); } catch {}
    if (targetStat && !targetStat.isDirectory()) {
      return juncResult(false, targetLink, masterPath, t('sw.symlinkFailed', `目标路径已被非目录文件占用: ${targetLink}`), false, 'TARGET_NOT_DIRECTORY');
    }
    if (fs.readdirSync(targetLink).length > 0) {
      try { this.healer.adoptIntoMaster(targetLink, masterPath); }
      catch (err: any) { return juncResult(false, targetLink, masterPath, t('sw.mergeFailed', err.message), false, 'ADOPT_FAILED'); }
      try { this.healer.backupDir(targetLink); }
      catch (err: any) { return juncResult(false, targetLink, masterPath, t('sw.backupFailed', err.message), false, err.message); }
    } else {
      try { fs.rmdirSync(targetLink); }
      catch (err: any) { return juncResult(false, targetLink, masterPath, t('sw.backupFailed', err.message), false, err.message); }
    }
    return null;
  }

  public ensureJunction(targetUid: string, masterUid?: string): JunctionResult {
    const targetParent = path.join(PATHS.EXTENSION_DATA_DIR, targetUid, 'CodeBuddyIDE');
    const targetLink = path.join(targetParent, targetUid);
    const masterRes = this.resolveUsableMasterPath(targetLink, masterUid);
    if (!masterRes.ok) return masterRes.earlyResult;
    const masterPath = masterRes.masterPath;
    if (path.resolve(targetLink).toLowerCase() === path.resolve(masterPath).toLowerCase()) {
      return juncResult(true, targetLink, masterPath, t('sw.junctionMaster'), true);
    }
    if (!fs.existsSync(targetParent)) fs.mkdirSync(targetParent, { recursive: true });
    const prepResult = this.prepareTargetLinkPath(targetLink, masterPath);
    if (prepResult) return prepResult;

    const isWin = process.platform === 'win32';
    try {
      fs.symlinkSync(masterPath, targetLink, isWin ? 'junction' : 'dir');
      return juncResult(true, targetLink, masterPath, t('sw.symlinkCreated', targetLink, masterPath));
    } catch {
      try {
        if (isWin) {
          child_process.execSync(`cmd /c mklink /J "${targetLink}" "${masterPath}"`, { stdio: 'pipe' });
          return juncResult(true, targetLink, masterPath, t('sw.junctionViaMklink', targetLink, masterPath));
        }
        child_process.execFileSync('ln', ['-s', masterPath, targetLink], { stdio: 'pipe' });
        return juncResult(true, targetLink, masterPath, t('sw.symlinkViaLn', targetLink, masterPath));
      } catch (err: any) {
        return juncResult(false, targetLink, masterPath, t(isWin ? 'sw.junctionFailed' : 'sw.symlinkFailed', err.message), false, err.message);
      }
    }
  }

  public async writeSwitchCommand(account: CodeBuddyAccount, customPath?: string): Promise<{ file: string; ts: number }> {
    const targetFile = customPath || this.customCmdPath || PATHS.BYOK_SWITCH_FILE;
    const targetDir = path.dirname(targetFile);
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });

    const nowMs = Date.now();
    const uid = account.uid;
    const label = account.nickname || account.email || uid;
    const tok = account.accessToken;
    const raw = account.authRaw && typeof account.authRaw === 'object' ? (account.authRaw as any) : undefined;
    const rawAuth = raw?.auth && typeof raw.auth === 'object' ? raw.auth : raw;
    const refresh = account.refreshToken || rawAuth?.refreshToken || raw?.refreshToken || '';
    const domain = account.domain || rawAuth?.domain || raw?.domain || 'copilot.tencent.com';
    const isCn = isCnAccount(domain);
    const normalizeMs = (v: unknown): number => {
      const n = Number(v || 0);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return Math.round(n < 10_000_000_000 ? n * 1000 : n);
    };
    const expiresAt = normalizeMs(account.expiresAt) || normalizeMs(rawAuth?.expiresAt) || (nowMs + 7200 * 1000);
    const expiresIn = Math.max(0, Math.floor((expiresAt - nowMs) / 1000));
    const rawRefreshExpIn = Number(rawAuth?.refreshExpiresIn || raw?.refreshExpiresIn || 0);
    const refreshExpiresIn = Number.isFinite(rawRefreshExpIn) && rawRefreshExpIn > 0 ? Math.floor(rawRefreshExpIn) : 0;
    const rawRefreshExpAt = normalizeMs(rawAuth?.refreshExpiresAt || raw?.refreshExpiresAt);
    const refreshExpiresAt = rawRefreshExpAt || (refreshExpiresIn > 0 ? nowMs + refreshExpiresIn * 1000 : 0);
    const rawLastRefresh = normalizeMs(rawAuth?.lastRefreshTime || raw?.lastRefreshTime);
    const lastRefreshTime = rawLastRefresh > 0 && rawLastRefresh <= nowMs + 60_000 ? rawLastRefresh : nowMs;
    const ent = extractEnterpriseInfo(account);
    const profileRaw = account.profileRaw && typeof account.profileRaw === 'object' ? (account.profileRaw as Record<string, any>) : undefined;
    const profileUid = String(profileRaw?.uid || profileRaw?.id || '').trim();
    const profileEnt = String(profileRaw?.enterpriseId || profileRaw?.enterprise_id || '').trim();
    const safeProfile = profileRaw && (!profileUid || profileUid === uid) && (!profileEnt || profileEnt === (ent.enterpriseId || ''))
      ? profileRaw
      : undefined;
    const accountObj: Record<string, any> = {
      ...(safeProfile || {}),
      id: uid, uid, label, nickname: label,
      pluginEnabled: safeProfile?.pluginEnabled === false ? false : true,
      lastLogin: true,
      ...(ent.enterpriseId ? { enterpriseId: ent.enterpriseId } : {}),
      ...(ent.enterpriseName ? { enterpriseName: ent.enterpriseName } : {}),
      ...(ent.accountType ? { type: ent.accountType } : {})
    };
    const rawAccounts = Array.isArray(raw?.accounts) ? raw.accounts : null;
    let accounts: Array<Record<string, any>>;
    if (rawAccounts && rawAccounts.length > 0 && rawAccounts.some((item: any) => item && String(item.uid || item.id || '') === uid)) {
      accounts = rawAccounts
        .filter((item: any) => item && typeof item === 'object')
        .map((item: any) => {
          const itemUid = String(item.uid || item.id || '');
          const itemEnt = String(item.enterpriseId || item.enterprise_id || '').trim();
          const isTarget = itemUid === uid && itemEnt === (ent.enterpriseId || '');
          return isTarget ? { ...item, ...accountObj, lastLogin: true } : { ...item, lastLogin: false };
        });
      if (!accounts.some((a) => a.lastLogin === true)) accounts = [accountObj, ...accounts];
    } else {
      accounts = [accountObj];
    }
    const authPayload: Record<string, any> = {
      accessToken: tok,
      refreshToken: refresh,
      tokenType: account.tokenType || rawAuth?.tokenType || 'Bearer',
      domain,
      expiresAt,
      expiresIn,
      ...(refreshExpiresIn > 0 ? { refreshExpiresIn } : {}),
      ...(refreshExpiresAt > 0 ? { refreshExpiresAt } : {}),
      lastRefreshTime,
      ...(typeof rawAuth?.scope === 'string' && rawAuth.scope ? { scope: rawAuth.scope } : {}),
      ...(typeof rawAuth?.sessionState === 'string' && rawAuth.sessionState ? { sessionState: rawAuth.sessionState } : {})
    };
    atomicWriteJsonSync(targetFile, {
      session: {
        id: isCn ? 'Tencent-Cloud.genie-ide-cn' : 'Tencent-Cloud.genie-ide-intl',
        token: tok, refreshToken: refresh, expiresAt, domain,
        accessToken: `${uid}+${tok}`, converted: true, account: accountObj,
        auth: authPayload,
        accounts
      },
      ts: nowMs, from: 'buddy-relay-hub'
    }, 2);
    return { file: targetFile, ts: nowMs };
  }

  public async waitForSwitchReceipt(cmdTs: number, timeoutMs: number = 8000, expectedUid: string = ''): Promise<SwitchReceipt> {
    const cmdFile = this.customCmdPath || PATHS.BYOK_SWITCH_FILE;
    const receiptFile = PATHS.BYOK_SWITCH_RESULT_FILE;
    const start = Date.now();
    const pollSteps = [20, 40, 80, 120, 200];
    let consumed = false;
    let stepIdx = 0;

    while (Date.now() - start < timeoutMs) {
      const waitMs = Math.min(pollSteps[Math.min(stepIdx++, pollSteps.length - 1)], Math.max(10, timeoutMs - (Date.now() - start)));
      await new Promise((r) => setTimeout(r, waitMs));
      if (!consumed && !fs.existsSync(cmdFile)) consumed = true;

      const readRes = readJsonFileSafe<any>(receiptFile);
      if (readRes.status !== 'ok') continue;
      const data = readRes.data;
      try { fs.unlinkSync(receiptFile); } catch {}
      if (data && Number(data.ts) === Number(cmdTs)) {
        if (data.ok) {
          if (!data.uid || (expectedUid && String(data.uid) !== String(expectedUid))) {
            return { verified: false, ok: false, skipped: false, legacyHost: false, message: t('sw.receiptUidMismatch') };
          }
          return { verified: true, ok: true, skipped: Boolean(data.skipped), legacyHost: false, message: data.skipped ? t('sw.receiptSkipped') : t('sw.receiptDone') };
        }
        return { verified: true, ok: false, skipped: false, legacyHost: false, message: t('sw.hostSwitchFailed', data.err || t('err.unknownError')) };
      }
    }
    return consumed
      ? { verified: false, ok: false, skipped: false, legacyHost: true, message: t('sw.legacyNoReceipt') }
      : { verified: false, ok: false, skipped: false, legacyHost: false, notConsumed: true, message: t('sw.noReceipt') };
  }

  public switchAccount(accountOrUid: CodeBuddyAccount | string, store?: AccountStore): Promise<SwitchResult> {
    const run = async () => {
      this._isSwitching = true;
      try { return await this.doSwitchAccount(accountOrUid, store); }
      finally { this._isSwitching = false; }
    };
    const next = this._switchQueue.then(run, run);
    this._switchQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  public readPendingCommandTs(): number | null {
    const res = readJsonFileSafe<{ ts?: unknown }>(this.customCmdPath || PATHS.BYOK_SWITCH_FILE);
    if (res.status !== 'ok') return null;
    const ts = Number(res.data?.ts);
    return Number.isFinite(ts) && ts > 0 ? ts : null;
  }

  public async reconcilePendingSwitch(store: AccountStore, expectedTs?: number): Promise<CodeBuddyAccount | null> {
    if (this._isSwitching) return null;
    const receiptFile = PATHS.BYOK_SWITCH_RESULT_FILE;
    const res = readJsonFileSafe<any>(receiptFile);
    if (res.status !== 'ok' || !res.data || typeof res.data !== 'object') return null;
    const data = res.data;
    const receiptTs = Number(data.ts || 0);
    if (expectedTs !== undefined && receiptTs !== Number(expectedTs)) return null;
    const pendingTs = this.readPendingCommandTs();
    if (pendingTs !== null && pendingTs !== receiptTs) return null;

    const isFresh = receiptTs > 0 && Date.now() - receiptTs < 24 * 60 * 60 * 1000;
    try { fs.unlinkSync(receiptFile); } catch {}
    if (!isFresh || !data.ok || !data.uid) return null;

    const matched = store.get(String(data.uid));
    if (!matched) return null;
    if (store.getActive()?.uid !== matched.uid) await store.setActive(matched.id);
    return matched;
  }

  private async ensureFreshTokenForSwitch(
    account: CodeBuddyAccount, store?: AccountStore
  ): Promise<{ ok: true } | { ok: false; detail?: string }> {
    if (!this.oauthService) return { ok: true };
    if (store) {
      const isRej = (rt: string) =>
        typeof (this.oauthService as any).isRefreshTokenRejected === 'function' && (this.oauthService as any).isRefreshTokenRejected(rt);
      await syncHostTokensToStore(store, { isRefreshTokenRejected: isRej }).catch(() => {});
      const synced = store.get(account.id) || store.get(account.uid);
      if (synced && synced !== account) {
        account.accessToken = synced.accessToken;
        account.refreshToken = synced.refreshToken;
        account.expiresAt = synced.expiresAt;
        account.status = synced.status;
      }
    }
    const now = Date.now();
    const ent = extractEnterpriseInfo(account);
    const hardExpired = account.status === 'expired' || (typeof account.expiresAt === 'number' && account.expiresAt > 0 && account.expiresAt <= now);
    const nearExpiry = !account.expiresAt || (account.expiresAt - now) < PRE_SWITCH_REFRESH_WINDOW_MS;
    let serverRejected = false;

    if (!hardExpired && !nearExpiry) {
      const verifyFn = (this.oauthService as any).verifyAccessToken;
      if (typeof verifyFn !== 'function') return { ok: true };
      const cacheKey = `${account.uid}:${account.accessToken}`;
      const verifiedAt = this.verifiedTokens.get(cacheKey) || 0;
      if (verifiedAt > 0 && now - verifiedAt < VERIFIED_TOKEN_TTL_MS) return { ok: true };
      const verdict = await verifyFn.call(this.oauthService, account.accessToken, account.domain, ent.enterpriseId || undefined);
      if (verdict === 'valid') {
        if (this.verifiedTokens.size >= 64) this.verifiedTokens.clear();
        this.verifiedTokens.set(cacheKey, Date.now());
        return { ok: true };
      }
      if (verdict !== 'unauthorized') return { ok: true };
      // 服务端明确返回 401（如 28 天长效 JWT 被后台吊销）：立即走 refreshToken 自救，绝不把死 Token 写入宿主引发 3004
      this.verifiedTokens.delete(cacheKey);
      serverRejected = true;
    }

    const refreshTok = account.refreshToken || (account.authRaw as any)?.refreshToken;
    if (!refreshTok) {
      if (serverRejected) {
        account.status = 'expired';
        if (store) await store.updateStatus(account.id, 'expired');
      }
      return (hardExpired || serverRejected) ? { ok: false, detail: 'missing refreshToken on expired/revoked account' } : { ok: true };
    }
    try {
      const refreshed = typeof (this.oauthService as any).refreshAccountWithLock === 'function'
        ? await (this.oauthService as any).refreshAccountWithLock(account, store, { domain: account.domain, enterpriseId: ent.enterpriseId || undefined, skipHostSync: true })
        : await this.oauthService.refreshAccessToken(refreshTok, account.domain, ent.enterpriseId || undefined);
      account.accessToken = refreshed.accessToken;
      if (refreshed.refreshToken) account.refreshToken = refreshed.refreshToken;
      account.expiresAt = Date.now() + (refreshed.expiresIn || 7200) * 1000;
      if (account.status === 'expired') account.status = 'idle';
      if (store) await store.upsert(account);
      this.verifiedTokens.set(`${account.uid}:${account.accessToken}`, Date.now());
      return { ok: true };
    } catch (err: any) {
      if (isAuthRefreshRejected(err)) {
        account.status = 'expired';
        if (store) await store.updateStatus(account.id, 'expired');
        return { ok: false, detail: err?.message || String(err) };
      }
      // 网络抖动或 5xx 临时不可用：若当前 accessToken 未硬过期且未被服务端明确 401 拒签则放行，否则 fail-closed 防 3004
      if (hardExpired || serverRejected) return { ok: false, detail: err?.message || String(err) };
      return { ok: true };
    }
  }

  private async doSwitchAccount(accountOrUid: CodeBuddyAccount | string, store?: AccountStore): Promise<SwitchResult> {
    let account: CodeBuddyAccount | undefined;
    if (typeof accountOrUid === 'string') {
      if (!store) throw new Error(t('err.uidNeedsStore'));
      account = store.get(accountOrUid) || store.find(accountOrUid);
      if (!account) throw new Error(t('err.notInPool', accountOrUid));
    } else account = accountOrUid;

    const label = resolveAccountDisplayName(account);
    const emptyJunction = juncResult(false, '', '', t('sw.patchHealFailed'));
    const patchResult = this.healPatch();
    if (!patchResult.success) {
      const msg = (patchResult.needsElevation || patchResult.error === 'UNSUPPORTED_HOST')
        ? patchResult.message
        : t('sw.patchInjectFailed', patchResult.message);
      return switchFail(account, patchResult, emptyJunction, msg,
        { needsElevation: patchResult.needsElevation, elevationPlan: patchResult.elevationPlan, error: patchResult.error, detail: patchResult.detail });
    }
    // preserve_before_switch：切号前先把当前宿主可能已刷新的在线令牌回收入库，防切走后丢失最新一次性 RT
    if (store) {
      const isRej = (rt: string) =>
        Boolean(this.oauthService) &&
        typeof (this.oauthService as any).isRefreshTokenRejected === 'function' &&
        (this.oauthService as any).isRefreshTokenRejected(rt);
      await syncHostTokensToStore(store, { isRefreshTokenRejected: isRej }).catch(() => {});
      const refreshedTarget = store.get(account.id) || store.get(account.uid);
      if (refreshedTarget && refreshedTarget !== account) {
        account.accessToken = refreshedTarget.accessToken;
        account.refreshToken = refreshedTarget.refreshToken;
        account.expiresAt = refreshedTarget.expiresAt;
        account.authRaw = refreshedTarget.authRaw;
        account.status = refreshedTarget.status;
      }
    }
    const freshCheck = await this.ensureFreshTokenForSwitch(account, store);
    if (!freshCheck.ok) {
      return switchFail(account, patchResult, emptyJunction, t('sw.tokenExpired', label), { error: 'TOKEN_EXPIRED', detail: freshCheck.detail });
    }
    const junctionResult = this.ensureJunction(account.uid);
    if (!junctionResult.success) {
      return switchFail(account, patchResult, junctionResult, junctionResult.message, { error: junctionResult.error || 'JUNCTION_FAILED' });
    }
    let cmdTs: number;
    try { cmdTs = (await this.writeSwitchCommand(account)).ts; }
    catch (err: any) { return switchFail(account, patchResult, junctionResult, t('sw.cmdWriteFailed', err.message), { error: err.message }); }

    if (patchResult.repatched) {
      return switchFail(account, patchResult, junctionResult, t('sw.repatchPending', label), { needsFullRestart: true, error: 'NEEDS_FULL_RESTART' });
    }

    const watcherLikelyAlive = this.isWatcherAlive(patchResult.mainJsPath);
    // 即使 mtime/state 暂时判定未就绪，也至少等待 2500ms（覆盖 500ms/2000ms 轮询周期），防止活 watcher 被 400ms 误杀踢进完整重启
    const receipt = await this.waitForSwitchReceipt(cmdTs, watcherLikelyAlive ? 8000 : 2500, account.uid);
    if (receipt.legacyHost) {
      await this.writeSwitchCommand(account);
      return switchFail(account, patchResult, junctionResult, t('sw.restartToComplete', label), { receipt, needsFullRestart: true, error: 'NEEDS_FULL_RESTART' });
    }
    if (receipt.notConsumed && !this.isWatcherAlive(patchResult.mainJsPath)) {
      return switchFail(account, patchResult, junctionResult, t('sw.watcherDownRestart', label), { receipt, needsFullRestart: true, error: 'NEEDS_FULL_RESTART' });
    }

    const confirmed = receipt.ok && receipt.verified;
    if (confirmed && store) await store.setActive(account.id);
    return {
      success: confirmed, account, patchResult, junctionResult, receipt,
      message: confirmed ? t('sw.switchedReceipt', label, receipt.skipped ? t('sw.receiptSkipSuffix') : '') : t('sw.notEffective', receipt.message),
      error: confirmed ? undefined : 'HOST_RECEIPT_UNCONFIRMED'
    };
  }

  public isWatcherAlive(mainPath: string, logOverridePath?: string): boolean {
    const logPath = logOverridePath || path.join(PATHS.CODEBUDDY_APPDATA_DIR, 'byok-watcher.log');
    let mainMtimeMs = 0;
    try { mainMtimeMs = fs.statSync(mainPath).mtimeMs; } catch { return false; }

    // 优先验证主进程写入的 PID 活性状态文件（不因日志静止或单次文件系统时间抖动误判）
    const statePath = path.join(path.dirname(logPath), 'byok-watcher-state.json');
    const stateRes = readJsonFileSafe<{ pid?: number; marker?: string; startedAt?: number }>(statePath);
    if (stateRes.status === 'ok' && stateRes.data) {
      const pid = Number(stateRes.data.pid || 0);
      const startedAt = Number(stateRes.data.startedAt || 0);
      if (Number.isInteger(pid) && pid > 1 && startedAt >= mainMtimeMs - 2000) {
        let pidAlive = false;
        try { process.kill(pid, 0); pidAlive = true; } catch (e: any) { pidAlive = e?.code === 'EPERM'; }
        const markerOk = !stateRes.data.marker || stateRes.data.marker === PATCH_V5.REVISION || stateRes.data.marker === PATCH_V5.V5_MARKER;
        if (pidAlive && markerOk) return true;
      }
    }

    try { return fs.statSync(logPath).mtimeMs >= mainMtimeMs - 1000; }
    catch { return false; }
  }

  public runDoctor(targetPath?: string, logOverridePath?: string): DoctorReport {
    const checks: DoctorCheck[] = [];
    const mainPath = targetPath || this.locateMainJs();
    if (!mainPath || !fs.existsSync(mainPath)) {
      checks.push({ id: 'main_js', ok: false, detail: t('doctor.mainMissing') });
      return { status: 'main_missing', checks, message: t('doctor.mainMissing') };
    }
    checks.push({ id: 'main_js', ok: true, detail: mainPath });

    let src: string;
    try { src = fs.readFileSync(mainPath, 'utf8'); }
    catch (err: any) {
      checks.push({ id: 'main_js', ok: false, detail: t('doctor.mainUnreadable', err.message) });
      return { status: 'main_missing', checks, message: t('doctor.mainUnreadable', err.message) };
    }
    const hasR3 = src.includes(PATCH_V5.V5_MARKER);
    checks.push({ id: 'patch', ok: hasR3, detail: hasR3 ? t('doctor.patchOk') : t('doctor.patchMissing') });
    const watcherAlive = this.isWatcherAlive(mainPath, logOverridePath);
    checks.push({ id: 'watcher', ok: watcherAlive, detail: watcherAlive ? t('doctor.watcherAlive') : t('doctor.watcherDown') });
    const cmdPending = fs.existsSync(this.customCmdPath || PATHS.BYOK_SWITCH_FILE);
    checks.push({ id: 'command', ok: true, detail: cmdPending ? t('doctor.cmdPending') : t('doctor.cmdIdle') });
    const comp = this.patchEngine.checkCompanionStatus(mainPath);
    if (comp.detected > 0) {
      checks.push({
        id: 'companion_hotswap',
        ok: comp.active === comp.detected,
        detail: comp.active === comp.detected
          ? t('doctor.companionOk', comp.active, comp.detected)
          : t('doctor.companionPartial', comp.active, comp.detected, comp.details.join(', '))
      });
    }

    if (!hasR3) {
      const rep = this.healPatch(mainPath);
      if (!rep.success) {
        checks.push({ id: 'repair', ok: false, detail: rep.message });
        return { status: rep.needsElevation ? 'needs_elevation' : 'repair_failed', checks, message: rep.message, elevationPlan: rep.elevationPlan };
      }
      checks.push({ id: 'repair', ok: true, detail: t('doctor.patchRepaired') });
      return { status: 'repaired_needs_full_restart', checks, message: t('doctor.repairedNeedsRestart') };
    }
    return watcherAlive
      ? { status: 'healthy', checks, message: t('doctor.healthy') }
      : { status: 'needs_full_restart', checks, message: t('doctor.needsRestart') };
  }
}
