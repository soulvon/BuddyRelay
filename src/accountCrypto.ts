/**
 * 账号凭据磁盘静态加密（AES-256-GCM，零 vscode 依赖）
 * 密文格式：enc:v1:<ivHex>:<tagHex>:<cipherHex>
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { PATHS } from './constants';
import { atomicWriteFileSync, normalizeCacheKey, withFileLockSync } from './atomicFile';

export const ENC_PREFIX = 'enc:v1:';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEX_RE = /^[0-9a-f]+$/i;
const RAW_TOKEN_KEYS = ['accessToken', 'access_token', 'refreshToken', 'refresh_token'] as const;
const masterKeyCache = new Map<string, Buffer>();

const resolveMasterKeyPath = (): string =>
  path.resolve(process.env.BUDDYRELAY_MASTER_KEY_FILE?.trim() || path.join(PATHS.RELAY_DIR, 'master.key'));

export const getMasterKeyCacheId = (): string => normalizeCacheKey(resolveMasterKeyPath());

function parseMasterKeyFile(keyPath: string): Buffer {
  const raw = fs.readFileSync(keyPath, 'utf8').trim();
  const key = raw.length === KEY_BYTES * 2 && HEX_RE.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== KEY_BYTES) throw new Error(`Invalid master key length (${key.length} bytes) at ${keyPath}`);
  return key;
}

function loadMasterKey(createIfMissing: boolean): Buffer {
  const keyPath = resolveMasterKeyPath();
  const cacheKey = normalizeCacheKey(keyPath);
  if (fs.existsSync(keyPath)) {
    const cached = masterKeyCache.get(cacheKey);
    if (cached) return cached;
    const key = parseMasterKeyFile(keyPath);
    masterKeyCache.set(cacheKey, key);
    return key;
  }
  masterKeyCache.delete(cacheKey);
  if (!createIfMissing) throw new Error(`Master key file not found: ${keyPath}`);
  return withFileLockSync(keyPath, () => {
    const key = fs.existsSync(keyPath) ? parseMasterKeyFile(keyPath) : crypto.randomBytes(KEY_BYTES);
    if (!fs.existsSync(keyPath)) atomicWriteFileSync(keyPath, key.toString('hex'), { encoding: 'utf8', mode: 0o600 });
    masterKeyCache.set(cacheKey, key);
    return key;
  });
}

function encryptWithKey(plain: string, key: Buffer): string {
  if (!plain || isEncryptedSecret(plain)) return plain || '';
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${ENC_PREFIX}${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptWithKey(stored: string, key: Buffer): string {
  if (!stored || !isEncryptedSecret(stored)) return stored || '';
  const parts = stored.slice(ENC_PREFIX.length).split(':');
  if (parts.length !== 3 || parts.some((p) => !p || !HEX_RE.test(p)) || parts[2].length % 2 !== 0) {
    throw new Error('Invalid encrypted credential payload');
  }
  const [iv, tag, cipherBuf] = parts.map((h) => Buffer.from(h, 'hex'));
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('Invalid encrypted credential IV or auth tag length');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(cipherBuf), decipher.final()]).toString('utf8');
}

export const isEncryptedSecret = (v: string): boolean => typeof v === 'string' && v.startsWith(ENC_PREFIX);

export function encryptSecret(plain: string): string {
  return !plain || isEncryptedSecret(plain) ? (plain || '') : encryptWithKey(plain, loadMasterKey(true));
}

export function decryptSecret(stored: string): string {
  return !stored || !isEncryptedSecret(stored) ? (stored || '') : decryptWithKey(stored, loadMasterKey(false));
}

type SecretCarrier = { accessToken?: string; refreshToken?: string; authRaw?: Record<string, any> };

function someSecretField(acc: SecretCarrier, pred: (val: string) => boolean): boolean {
  if (typeof acc.accessToken === 'string' && pred(acc.accessToken)) return true;
  if (typeof acc.refreshToken === 'string' && pred(acc.refreshToken)) return true;
  if (acc.authRaw && typeof acc.authRaw === 'object') {
    for (const k of RAW_TOKEN_KEYS) {
      const v = acc.authRaw[k];
      if (typeof v === 'string' && pred(v)) return true;
    }
  }
  return false;
}

export function hasPlaintextAccountSecret(acc: SecretCarrier): boolean {
  return someSecretField(acc, (v) => v.length > 0 && !isEncryptedSecret(v));
}

function mapAccountSecrets<T extends SecretCarrier>(
  acc: T,
  shouldMap: (v: string) => boolean,
  createKeyIfMissing: boolean,
  transform: (v: string, key: Buffer) => string
): T {
  const out = { ...acc } as T;
  if (acc.authRaw && typeof acc.authRaw === 'object') out.authRaw = { ...acc.authRaw };
  if (!someSecretField(out, shouldMap)) return out;
  const key = loadMasterKey(createKeyIfMissing);
  if (typeof out.accessToken === 'string' && shouldMap(out.accessToken)) out.accessToken = transform(out.accessToken, key);
  if (typeof out.refreshToken === 'string' && shouldMap(out.refreshToken)) out.refreshToken = transform(out.refreshToken, key);
  if (out.authRaw && typeof out.authRaw === 'object') {
    for (const k of RAW_TOKEN_KEYS) {
      const v = out.authRaw[k];
      if (typeof v === 'string' && shouldMap(v)) out.authRaw[k] = transform(v, key);
    }
  }
  return out;
}

export function encryptAccountSecrets<T extends { accessToken?: string; refreshToken?: string }>(acc: T): T {
  return mapAccountSecrets(acc as T & SecretCarrier, (v) => v.length > 0 && !isEncryptedSecret(v), true, encryptWithKey);
}

export function decryptAccountSecrets<T extends { accessToken?: string; refreshToken?: string }>(acc: T): T {
  return mapAccountSecrets(acc as T & SecretCarrier, isEncryptedSecret, false, decryptWithKey);
}
