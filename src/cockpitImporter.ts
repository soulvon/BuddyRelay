import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { PATHS } from './constants';
import { CodeBuddyAccount, AccountStore } from './accountStore';
import { extractEnterpriseInfo, resolveEnterprisePaymentType } from './domain';
import { t } from './i18n';

export interface CockpitEnvelope {
  version: number; kind: string; algorithm: string; key_id: string; nonce: string; ciphertext: string; encrypted_at?: number;
}
export interface CockpitImportResult {
  success: boolean; totalFound: number; decryptedCount: number; importedAccounts: CodeBuddyAccount[]; errors: Array<{ file: string; error: string }>;
}
export interface CockpitVerificationResult {
  hasKey: boolean; hasAccountsDir: boolean; accountFilesCount: number; verified: boolean; message: string;
}

const toMs = (raw: any, fallback: number): number => {
  const n = Number(raw || 0);
  if (!n) return fallback;
  return n > 0 && n < 10_000_000_000 ? n * 1000 : n;
};

/** Cockpit Tools AES-256-GCM 账号密文池解密迁移引擎 */
export class CockpitImporter {
  private keyFilePath: string;
  private accountsDirPath: string;

  constructor(options?: { keyFilePath?: string; accountsDirPath?: string; indexFilePath?: string }) {
    this.keyFilePath = options?.keyFilePath || PATHS.COCKPIT_KEY_FILE;
    this.accountsDirPath = options?.accountsDirPath || PATHS.COCKPIT_ACCOUNTS_DIR;
  }

  private listJsonFiles(): string[] {
    return fs.readdirSync(this.accountsDirPath).filter((f) => f.endsWith('.json') && !f.endsWith('.bak'));
  }

  public readMasterKey(): Buffer {
    if (!fs.existsSync(this.keyFilePath)) throw new Error(t('err.ckKeyMissing', this.keyFilePath));
    const keyBuf = Buffer.from(fs.readFileSync(this.keyFilePath, 'utf8').trim(), 'base64');
    if (keyBuf.length !== 32) throw new Error(t('err.ckKeyLength', keyBuf.length));
    return keyBuf;
  }

  public verifyCockpitStorage(): CockpitVerificationResult {
    const hasKey = fs.existsSync(this.keyFilePath);
    const hasAccountsDir = fs.existsSync(this.accountsDirPath);
    let files: string[] = [];
    if (hasAccountsDir) { try { files = this.listJsonFiles(); } catch { /* ignore */ } }

    let verified = false;
    let message = '';
    if (!hasKey) message = t('ck.verifyNoKey', this.keyFilePath);
    else if (!hasAccountsDir || files.length === 0) message = t('ck.verifyNoAccounts', this.accountsDirPath);
    else {
      try {
        this.decryptFile(path.join(this.accountsDirPath, files[0]), this.readMasterKey());
        verified = true;
        message = t('ck.verifyOk', files.length);
      } catch (err: any) { message = t('ck.verifyFailed', err.message); }
    }
    return { hasKey, hasAccountsDir, accountFilesCount: files.length, verified, message };
  }

  public decryptEnvelope(envelope: CockpitEnvelope, masterKey: Buffer): CodeBuddyAccount {
    if (envelope.algorithm !== 'AES-256-GCM') throw new Error(t('err.ckAlgoUnsupported', envelope.algorithm));
    const rawCipher = Buffer.from(envelope.ciphertext, 'base64');
    if (rawCipher.length < 16) throw new Error(t('err.ckCipherShort'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, Buffer.from(envelope.nonce, 'base64'));
    decipher.setAuthTag(rawCipher.subarray(rawCipher.length - 16));
    const decrypted = decipher.update(rawCipher.subarray(0, rawCipher.length - 16), undefined, 'utf8') + decipher.final('utf8');
    return this.transformToAccountModel(JSON.parse(decrypted));
  }

  public decryptFile(filePath: string, masterKey?: Buffer): CodeBuddyAccount {
    return this.decryptEnvelope(JSON.parse(fs.readFileSync(filePath, 'utf8')), masterKey || this.readMasterKey());
  }

  private transformToAccountModel(raw: any): CodeBuddyAccount {
    const now = Date.now();
    const uid = raw.uid || raw.profile_raw?.uid || raw.id || '';
    const email = raw.email || raw.nickname || raw.profile_raw?.nickname || uid;
    const accessToken = raw.access_token || raw.auth_raw?.accessToken || '';
    const safeRawId = typeof raw.id === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(raw.id) ? raw.id : '';
    const ent = extractEnterpriseInfo({
      enterpriseId: raw.enterprise_id ?? raw.enterpriseId, enterpriseName: raw.enterprise_name ?? raw.enterpriseName,
      accountType: raw.account_type ?? raw.accountType, profileRaw: raw.profile_raw, authRaw: raw.auth_raw, accessToken
    });
    const rawPayType = String(raw.payment_type || 'free').trim();
    return {
      id: safeRawId || `codebuddy_cn_${uid.replace(/-/g, '')}`, uid, email,
      nickname: raw.nickname || raw.profile_raw?.nickname || email,
      accessToken, refreshToken: raw.refresh_token || raw.auth_raw?.refreshToken || '',
      tokenType: raw.token_type || raw.auth_raw?.tokenType || 'Bearer',
      expiresAt: toMs(raw.expires_at, now + 30 * 24 * 3600 * 1000),
      domain: raw.domain || raw.auth_raw?.domain || 'www.codebuddy.cn',
      paymentType: (!rawPayType || rawPayType === 'free') && ent.enterpriseId ? resolveEnterprisePaymentType(ent.accountType, ent.enterpriseId) : (rawPayType || 'free'),
      ...(ent.enterpriseId ? { enterpriseId: ent.enterpriseId } : {}),
      ...(ent.enterpriseName ? { enterpriseName: ent.enterpriseName } : {}),
      ...(ent.accountType ? { accountType: ent.accountType } : {}),
      quotaRaw: raw.quota_raw, authRaw: raw.auth_raw, profileRaw: raw.profile_raw, usageRaw: raw.usage_raw,
      status: raw.status === 'normal' ? 'idle' : (raw.status || 'idle'),
      checkinStreak: typeof raw.checkin_streak === 'number' ? raw.checkin_streak : 0,
      todayCheckedIn: Boolean(raw.today_checked_in),
      createdAt: toMs(raw.created_at, now), lastUsed: toMs(raw.last_used, now)
    };
  }

  public findAccountByUid(uid: string): CodeBuddyAccount | undefined {
    if (!fs.existsSync(this.accountsDirPath)) return undefined;
    const masterKey = this.readMasterKey();
    for (const filename of this.listJsonFiles()) {
      try {
        const account = this.decryptFile(path.join(this.accountsDirPath, filename), masterKey);
        if (account.uid === uid) return account;
      } catch { /* skip broken */ }
    }
    return undefined;
  }

  public async importToStore(store?: AccountStore): Promise<CockpitImportResult> {
    const result: CockpitImportResult = { success: false, totalFound: 0, decryptedCount: 0, importedAccounts: [], errors: [] };
    if (!fs.existsSync(this.accountsDirPath)) { result.errors.push({ file: this.accountsDirPath, error: t('ck.dirMissing') }); return result; }
    let masterKey: Buffer;
    try { masterKey = this.readMasterKey(); }
    catch (err: any) { result.errors.push({ file: this.keyFilePath, error: t('ck.keyReadFailed', err.message) }); return result; }

    const files = this.listJsonFiles();
    result.totalFound = files.length;
    for (const filename of files) {
      try { result.importedAccounts.push(this.decryptFile(path.join(this.accountsDirPath, filename), masterKey)); result.decryptedCount++; }
      catch (err: any) { result.errors.push({ file: filename, error: err.message }); }
    }
    if (store && result.importedAccounts.length > 0) await store.upsertBatch(result.importedAccounts);
    result.success = result.decryptedCount > 0;
    return result;
  }
}
