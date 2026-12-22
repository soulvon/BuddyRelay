import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AccountStore, CodeBuddyAccount, cleanDisplayName, maskName, maskUid, resolveAccountDisplayName } from './accountStore';
import { CheckinService, todayCN } from './checkinService';
import { CockpitImporter } from './cockpitImporter';
import { extractEnterpriseInfo, parseJwtPayloadSafe, resolveEnterprisePaymentType } from './domain';
import { readHostLoginUid } from './hostSession';
import { readHostSharedAccountForImport } from './hostTokenSync';
import { t } from './i18n';

export type NotifyFn = (level: 'success' | 'error' | 'warn', message: string, detail?: string) => void;
export type SetOperatingFn = (isOperating: boolean, message?: string) => void;

const SAFE_ACCOUNT_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const JWT_LINE_RE = /\b(eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+)\b/;
const JWT_GLOBAL_RE = /\b(eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+)\b/g;

export function formatAccountLabel(
  account: Pick<CodeBuddyAccount, 'nickname' | 'email' | 'uid'> & { displayName?: string },
  privacyMode: boolean = false
): string {
  const raw = resolveAccountDisplayName(account);
  return !privacyMode || !raw ? raw : maskName(raw, true);
}

/** 解码 JWT Payload（复用 domain.parseJwtPayloadSafe） */
export function parseJwtPayload(token: string): Record<string, any> | null {
  return parseJwtPayloadSafe(token);
}

/** 规范化外部导入账号字段并进行安全校验 */
export function normalizeImportedAccount(raw: any): CodeBuddyAccount | null {
  if (!raw) return null;
  const data: Record<string, any> | null = typeof raw === 'string' ? { access_token: raw.trim() } : (typeof raw === 'object' ? raw : null);
  const accessToken = data?.accessToken || data?.access_token || data?.token;
  if (!data || !accessToken || typeof accessToken !== 'string') return null;

  const jwt = parseJwtPayload(accessToken);
  const uid = data.uid || data.id || jwt?.sub || jwt?.uid;
  if (!uid) return null;

  const now = Date.now();
  const uidStr = String(uid).trim();
  const rawId = typeof data.id === 'string' ? data.id.trim() : '';
  const safeId = SAFE_ACCOUNT_ID_RE.test(rawId) ? rawId : `imported_${uidStr.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 24) || 'acc'}_${now}`;

  const rawPayment = String(data.paymentType || data.payment_type || 'free').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 32);
  const ent = extractEnterpriseInfo({
    enterpriseId: data.enterpriseId ?? data.enterprise_id, enterpriseName: data.enterpriseName ?? data.enterprise_name,
    accountType: data.accountType ?? data.account_type, profileRaw: data.profileRaw || data.profile_raw,
    authRaw: data.authRaw || data.auth_raw, accessToken
  });
  const paymentType = (!rawPayment || rawPayment === 'free') && ent.enterpriseId ? resolveEnterprisePaymentType(ent.accountType, ent.enterpriseId) : (rawPayment || 'free');

  let expiresAt = Number(data.expiresAt ?? data.expires_at ?? (jwt?.exp ? Number(jwt.exp) * 1000 : 0));
  if (!Number.isFinite(expiresAt) || expiresAt < 0) expiresAt = 0;
  if (expiresAt > 0 && expiresAt < 10_000_000_000) expiresAt *= 1000;

  return {
    id: safeId, uid: uidStr,
    email: String(data.email || jwt?.preferred_username || data.nickname || uidStr),
    nickname: String(data.nickname || jwt?.nickname || data.email || jwt?.preferred_username || uidStr),
    displayName: cleanDisplayName(data.displayName ?? data.display_name),
    accessToken: accessToken.trim(),
    refreshToken: String(data.refreshToken || data.refresh_token || ''),
    tokenType: String(data.tokenType || data.token_type || 'Bearer'),
    expiresAt, domain: String(data.domain || 'www.codebuddy.cn'), paymentType,
    ...(ent.enterpriseId ? { enterpriseId: ent.enterpriseId } : {}),
    ...(ent.enterpriseName ? { enterpriseName: ent.enterpriseName } : {}),
    ...(ent.accountType ? { accountType: ent.accountType } : {}),
    ...(typeof data.quotaUnlimited === 'boolean' ? { quotaUnlimited: data.quotaUnlimited } : {}),
    ...(typeof data.quotaResetAt === 'number' ? { quotaResetAt: data.quotaResetAt } : {}),
    quotaRaw: data.quotaRaw || data.quota_raw, authRaw: data.authRaw || data.auth_raw,
    profileRaw: data.profileRaw || data.profile_raw, usageRaw: data.usageRaw || data.usage_raw,
    status: data.status === 'disabled' ? 'disabled' : 'idle',
    checkinStreak: typeof data.checkinStreak === 'number' ? data.checkinStreak : (typeof data.checkin_streak === 'number' ? data.checkin_streak : 0),
    todayCheckedIn: Boolean(data.todayCheckedIn ?? data.today_checked_in),
    lastCheckinDate: data.lastCheckinDate || data.last_checkin_date,
    lastCheckinTime: data.lastCheckinTime || data.last_checkin_time,
    totalCredits: typeof data.totalCredits === 'number' ? data.totalCredits : undefined,
    basePackage: data.basePackage, activityPackage: data.activityPackage,
    createdAt: Number(data.createdAt || now), lastUsed: Number(data.lastUsed || now),
    notes: typeof data.notes === 'string' && data.notes.trim() ? data.notes.trim() : undefined,
    tags: Array.isArray(data.tags) ? Array.from(new Set(data.tags.map((v: any) => String(v).trim()).filter(Boolean))) : undefined
  };
}

export function parseSmartAccountsInput(text: string): any[] {
  const raw = text.trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.accounts)) return parsed.accounts;
    return parsed && typeof parsed === 'object' ? [parsed] : [];
  } catch { /* 按行智能识别 */ }

  const items: any[] = [];
  for (const line of raw.split('\n').map((l) => l.trim()).filter(Boolean)) {
    if (line.startsWith('#') || line.startsWith('//')) continue;
    if (JWT_LINE_RE.test(line)) {
      const allJwts = line.match(JWT_GLOBAL_RE) || [];
      items.push({ access_token: allJwts[0], refresh_token: allJwts[1] || '' });
      continue;
    }
    const parts = line.split(/\s*[-]{2,}\s*|\s*[,|\t]\s*/).filter(Boolean);
    if (parts.length >= 2) {
      if (parts[1].startsWith('eyJ')) items.push({ uid: parts[0], access_token: parts[1] });
      else if (parts[0].startsWith('eyJ')) items.push({ access_token: parts[0], uid: parts[1] });
    }
  }
  return items;
}

export async function importAccountsFromText(
  text: string, store: AccountStore, checkinService: CheckinService, callbacks: { setOperating: SetOperatingFn; sendNotify: NotifyFn }
): Promise<void> {
  const raw = text.trim();
  if (!raw) { callbacks.sendNotify('error', t('err.importEmpty')); return; }
  callbacks.setOperating(true, t('msg.parsingImport'));
  try {
    const items = parseSmartAccountsInput(raw);
    if (items.length === 0) { callbacks.sendNotify('error', t('err.importUnrecognized')); return; }
    let freshCount = 0; let updatedCount = 0; let skippedCount = 0;
    const allToSave: CodeBuddyAccount[] = [];
    for (const item of items) {
      const acc = normalizeImportedAccount(item);
      if (!acc) { skippedCount++; continue; }
      const existing = store.get(acc.id) || store.get(acc.uid);
      if (existing) {
        existing.accessToken = acc.accessToken;
        if (acc.refreshToken) existing.refreshToken = acc.refreshToken;
        if (acc.expiresAt) existing.expiresAt = acc.expiresAt;
        if (acc.quotaRaw) existing.quotaRaw = acc.quotaRaw;
        if (acc.enterpriseId) existing.enterpriseId = acc.enterpriseId;
        if (acc.enterpriseName) existing.enterpriseName = acc.enterpriseName;
        if (acc.accountType) existing.accountType = acc.accountType;
        if (acc.paymentType && acc.paymentType !== 'free') existing.paymentType = acc.paymentType;
        if (existing.status === 'expired') existing.status = 'idle';
        if (!existing.displayName?.trim() && acc.displayName) existing.displayName = acc.displayName;
        if (!existing.tags?.length && acc.tags) existing.tags = acc.tags;
        if (!existing.notes?.trim() && acc.notes) existing.notes = acc.notes;
        existing.lastUsed = Date.now();
        allToSave.push(existing);
        updatedCount++;
      } else {
        allToSave.push(acc);
        freshCount++;
      }
    }
    if (allToSave.length > 0) {
      await store.upsertBatch(allToSave);
      checkinService.batchSyncStatus(allToSave, store).catch(() => {});
    }
    if (freshCount > 0 || updatedCount > 0) {
      const parts = [freshCount > 0 ? t('import.added', freshCount) : '', updatedCount > 0 ? t('import.updated', updatedCount) : '', skippedCount > 0 ? t('import.skipped', skippedCount) : ''].filter(Boolean);
      callbacks.sendNotify('success', t('msg.importDone', parts.join('，')));
    } else callbacks.sendNotify('error', t('err.importAllInvalid', skippedCount));
  } catch (err: any) { callbacks.sendNotify('error', t('err.importError', err?.message || String(err))); }
  finally { callbacks.setOperating(false); }
}

export async function importFromFileDialog(
  store: AccountStore, checkinService: CheckinService, callbacks: { setOperating: SetOperatingFn; sendNotify: NotifyFn }
): Promise<void> {
  const uris = await vscode.window.showOpenDialog({
    canSelectMany: false, filters: { [t('fileFilter.jsonAccounts')]: ['json'], [t('fileFilter.allFiles')]: ['*'] }, openLabel: t('fileFilter.openLabel')
  });
  if (!uris?.[0]) return;
  callbacks.setOperating(true, t('msg.readingFile'));
  try { await importAccountsFromText(await fs.promises.readFile(uris[0].fsPath, 'utf8'), store, checkinService, callbacks); }
  catch (err: any) { callbacks.sendNotify('error', t('err.readFileFailed', err?.message || String(err))); }
  finally { callbacks.setOperating(false); }
}

export async function readLocalHostAccount(
  importer: CockpitImporter, store: AccountStore, checkinService: CheckinService, callbacks: { setOperating: SetOperatingFn; sendNotify: NotifyFn }
): Promise<void> {
  callbacks.setOperating(true, t('msg.readingLocalSession'));
  try {
    const uid = readHostLoginUid();
    if (!uid) { callbacks.sendNotify('error', t('err.noLocalSession')); return; }
    if (store.get(uid)) { callbacks.sendNotify('error', t('err.duplicateAccount')); return; }
    let account: CodeBuddyAccount | undefined;
    let vaultErr: string | undefined;
    try { account = importer.findAccountByUid(uid); }
    catch (err: any) { vaultErr = err?.message || String(err); }
    if (!account) {
      account = readHostSharedAccountForImport(uid) || undefined;
    }
    if (!account) {
      callbacks.sendNotify('error', t('err.localTokenLocked', uid, vaultErr || t('err.localNoVaultMatch')));
      return;
    }
    await store.upsert(account);
    checkinService.syncAccountStatus(account, store).catch(() => {});
    callbacks.sendNotify('success', t('msg.localImported', formatAccountLabel(account, store.getPrivacyMode?.() ?? false)));
  } catch (err: any) { callbacks.sendNotify('error', t('err.localImportFailed', err?.message || String(err))); }
  finally { callbacks.setOperating(false); }
}

export async function exportAccounts(store: AccountStore, mode: 'full' | 'masked' = 'full', sendNotify: NotifyFn): Promise<void> {
  const list = store.getAll();
  if (list.length === 0) { sendNotify('error', t('err.exportEmpty')); return; }
  const isMasked = mode === 'masked';
  const exportData = list.map((acc) => (isMasked ? {
    id: acc.id, uid: maskUid(acc.uid, true),
    email: formatAccountLabel({ nickname: acc.email, email: acc.email, uid: acc.uid }, true),
    nickname: formatAccountLabel({ nickname: acc.nickname, email: acc.email, uid: acc.uid }, true),
    displayName: acc.displayName ? maskName(acc.displayName, true) : undefined,
    status: acc.status, totalCredits: acc.totalCredits ?? 0, paymentType: acc.paymentType || 'free', notes: acc.notes, tags: acc.tags
  } : acc));

  const uri = await vscode.window.showSaveDialog({
    filters: { 'JSON Files': ['json'] },
    defaultUri: vscode.Uri.file(`buddyrelay-accounts-${isMasked ? 'masked' : 'backup'}-${todayCN()}.json`),
    title: isMasked ? t('saveTitle.masked') : t('saveTitle.full')
  });
  if (!uri) return;
  try {
    await fs.promises.writeFile(uri.fsPath, JSON.stringify(exportData, null, 2), { encoding: 'utf8', mode: isMasked ? 0o644 : 0o600 });
    sendNotify('success', t('msg.exported', isMasked ? t('exportMode.masked') : t('exportMode.full'), path.basename(uri.fsPath)));
  } catch (err: any) { sendNotify('error', t('err.exportWriteFailed', err?.message || String(err))); }
}
