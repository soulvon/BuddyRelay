/**
 * 账号域名、企业租户判定、鉴权请求头与有界并发辅助原语（纯函数，零 vscode 依赖）
 */
import { API_ENDPOINTS } from './constants';
import type { HttpCompatResponse } from './httpClient';

export interface EnterpriseIdentity {
  enterpriseId: string;
  enterpriseName: string;
  accountType: string;
}

export interface EnterpriseAccountLike {
  uid?: string;
  enterpriseId?: string;
  enterpriseName?: string;
  accountType?: string;
  profileRaw?: Record<string, any>;
  authRaw?: Record<string, any>;
  accessToken?: string;
}

export function parseJwtPayloadSafe(token?: string): Record<string, any> | null {
  if (!token || typeof token !== 'string') return null;
  try {
    const parts = token.trim().split('.');
    if (parts.length < 2) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const parsed = JSON.parse(Buffer.from(base64, 'base64').toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function pickNonEmptyStr(...vals: unknown[]): string {
  for (const v of vals) {
    if (typeof v === 'string') {
      const s = v.trim();
      if (s && s !== 'personal') return s;
    }
  }
  return '';
}

export function extractEnterpriseInfo(account?: EnterpriseAccountLike): EnterpriseIdentity {
  if (!account || typeof account !== 'object') return { enterpriseId: '', enterpriseName: '', accountType: '' };
  const rawP = account.profileRaw && typeof account.profileRaw === 'object' ? account.profileRaw : {};
  const accUid = typeof account.uid === 'string' ? account.uid.trim() : '';
  const profUid = String(rawP.uid || rawP.id || '').trim();
  const p = (!accUid || !profUid || profUid === accUid) ? rawP : {};
  const a = account.authRaw && typeof account.authRaw === 'object' ? account.authRaw : {};
  const jwt = (!account.enterpriseId && !p.enterpriseId && !p.enterprise_id && !p.tenantId && !p.tenant_id && !a.enterpriseId && !a.enterprise_id)
    ? parseJwtPayloadSafe(account.accessToken)
    : null;

  const enterpriseId = pickNonEmptyStr(
    account.enterpriseId, p.enterpriseId, p.enterprise_id, p.tenantId, p.tenant_id,
    a.enterpriseId, a.enterprise_id, a.tenantId, a.tenant_id,
    jwt?.enterpriseId, jwt?.enterprise_id, jwt?.tenantId, jwt?.tenant_id
  );
  const enterpriseName = pickNonEmptyStr(account.enterpriseName, p.enterpriseName, p.enterprise_name, a.enterpriseName, a.enterprise_name);
  const accountType = pickNonEmptyStr(
    account.accountType, p.type, p.accountType, p.account_type, a.type, a.accountType, a.account_type
  ) || (typeof p.type === 'string' ? p.type.trim() : '');
  return { enterpriseId, enterpriseName, accountType };
}

export function isEnterpriseAccount(account?: EnterpriseAccountLike): boolean {
  return Boolean(extractEnterpriseInfo(account).enterpriseId);
}

export function resolveEnterprisePaymentType(accountType?: string, enterpriseId?: string): string {
  const t = String(accountType || '').trim().toLowerCase();
  if (t === 'ultimate' || t === 'exclusive') return t;
  return enterpriseId && String(enterpriseId).trim() ? 'enterprise' : 'free';
}

export function buildEnterpriseHeaders(accountOrId?: EnterpriseAccountLike | string): Record<string, string> {
  const eid = typeof accountOrId === 'string' ? accountOrId.trim() : extractEnterpriseInfo(accountOrId).enterpriseId;
  return eid ? { 'X-Enterprise-Id': eid, 'X-Tenant-Id': eid } : {};
}

export function isCnAccount(domain?: string): boolean {
  return !domain || (!domain.includes('codebuddy.ai') && !domain.includes('workbuddy.ai'));
}

export function resolveDomainHost(domain?: string, fallbackBase?: string): string {
  const d = String(domain || '').trim();
  if (d && d !== 'cn' && d !== 'intl' && !/^https?:\/\//i.test(d)) return d;
  if (/^https?:\/\//i.test(d)) {
    try { return new URL(d).hostname; } catch { /* ignore */ }
  }
  try { return new URL(fallbackBase || API_ENDPOINTS.CODEBUDDY_CN_BASE).hostname; } catch { return 'www.codebuddy.cn'; }
}

export function isUnauthorizedResponse(res: Pick<HttpCompatResponse<any>, 'status' | 'data'>): boolean {
  if (res.status === 401) return true;
  const code = res.data?.code;
  if (code === 401 || code === 10002) return true;
  return /unauthorized|token.*expir|invalid.*token|not.*login|login.*expir/i.test(String(res.data?.msg || res.data?.message || ''));
}

export function buildAuthHeaders(
  account: EnterpriseAccountLike & { accessToken?: string; uid?: string; domain?: string },
  baseUrl?: string,
  extra?: Record<string, string>,
  enterpriseOverride?: EnterpriseAccountLike | string
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: 'Bearer ' + (account.accessToken || ''),
    'X-Domain': resolveDomainHost(account.domain, baseUrl),
    ...buildEnterpriseHeaders(enterpriseOverride !== undefined ? enterpriseOverride : account),
    ...extra
  };
  if (account.uid) headers['X-User-Id'] = account.uid;
  return headers;
}

/** 保序有界并发执行器 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }));
  return results;
}
