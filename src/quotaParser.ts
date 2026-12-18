import type { QuotaPackageItem } from './types';
import { EnterpriseIdentity, resolveEnterprisePaymentType } from './domain';

/** 账号配额响应纯解析引擎（5.0.0 新聚合 / 旧分页 / 企业周期额度） */
export interface DetailedQuotaResult {
  totalCredits?: number; basePackage: QuotaPackageItem; activityPackage: QuotaPackageItem;
  isEnterprise?: boolean; quotaUnlimited?: boolean; quotaResetAt?: number;
  enterpriseId?: string; enterpriseName?: string; accountType?: string; paymentType?: string;
}
export interface QuotaLabels { base: string; activity: string; enterprise: string; }

const BASE_FREE_CODES = new Set(['TCACA_code_001_PqouKr6QWV', 'TCACA_code_006_DbXS0lrypC', 'TCACA_code_008_cfWoLwvjU4', 'TCACA_code_035_ArVxJcGDsm']);
const PAID_PLAN_CODES = new Set([
  'TCACA_code_002_AkiJS3ZHF5', 'TCACA_code_005_maRGyrHhw1', 'TCACA_code_003_FAnt7lcmRT',
  'TCACA_code_023_4xbGhMrE6q', 'TCACA_code_026_BaESVICNoi', 'TCACA_code_027_0FCGVA6vSa', 'TCACA_code_043_6oIkxT7Z0S'
]);
const TRIAL_PLAN_CODES = new Set(['TCACA_code_039_KRcQj7wUat', 'TCACA_code_040_mi9rCYg46x']);

const round2 = (n: number): number => Math.round(n * 100) / 100;
const round1 = (n: number): number => Math.round(n * 10) / 10;
const toNum = (v: unknown): number => { const n = parseFloat(String(v ?? 0)); return Number.isFinite(n) ? n : 0; };
const clampPct = (remain: number, total: number): number => (total > 0 ? round1(Math.max(0, Math.min(100, (remain / total) * 100))) : 0);
const isBaseOrPlanPackage = (code: string, name: string = ''): boolean =>
  BASE_FREE_CODES.has(code) || PAID_PLAN_CODES.has(code) || TRIAL_PLAN_CODES.has(code) || name.includes('基础') || name.includes('体验');

export function parseResetTimestamp(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw < 10_000_000_000 ? raw * 1000 : raw;
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num < 10_000_000_000 ? num * 1000 : num;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return undefined;
}

export function buildEmptyPersonalQuota(labels: QuotaLabels, totalCredits: number = 0): DetailedQuotaResult {
  return {
    totalCredits: round2(Math.max(0, totalCredits)), quotaUnlimited: false,
    basePackage: { title: labels.base, count: 0, remain: 0, total: 0, percent: 0 },
    activityPackage: { title: labels.activity, count: 0, remain: 0, total: 0, percent: 0 }
  };
}

function inferPersonalPaymentType(subCode: string, isPaidUser: boolean, pkgCodes: Set<string>): string | undefined {
  if (PAID_PLAN_CODES.has(subCode) || [...pkgCodes].some((c) => PAID_PLAN_CODES.has(c))) return 'pro';
  if (TRIAL_PLAN_CODES.has(subCode) || [...pkgCodes].some((c) => TRIAL_PLAN_CODES.has(c))) return 'trial';
  return isPaidUser ? 'pro' : undefined;
}

function buildPersonalQuotaResult(
  labels: QuotaLabels, bCount: number, bRemain: number, bTotal: number, aCount: number, aRemain: number, aTotal: number,
  totalCredits: number, inferredPay?: string
): DetailedQuotaResult {
  return {
    totalCredits, quotaUnlimited: false, ...(inferredPay ? { paymentType: inferredPay } : {}),
    basePackage: { title: labels.base, count: bCount, remain: round2(bRemain), total: round2(bTotal), percent: clampPct(bRemain, bTotal) },
    activityPackage: { title: labels.activity, count: aCount, remain: round2(aRemain), total: round2(aTotal), percent: clampPct(aRemain, aTotal) }
  };
}

export function parseUserResourceSummary(data: any, labels: QuotaLabels): { quota: DetailedQuotaResult; empty: boolean } | null {
  if (!data || typeof data !== 'object') return null;
  const pkgs = Array.isArray(data.Packages) ? data.Packages : [];
  const rawTotal = data.TotalCredits !== undefined && data.TotalCredits !== null ? toNum(data.TotalCredits) : NaN;
  const subCode = String(data.SubscriptionPackageCode || '').trim();
  const isPaidUser = Boolean(data.IsPaidUser);

  if (pkgs.length === 0) {
    const inferredPay = inferPersonalPaymentType(subCode, isPaidUser, new Set());
    return {
      empty: true,
      quota: { ...buildEmptyPersonalQuota(labels, Number.isFinite(rawTotal) ? Math.max(0, rawTotal) : 0), ...(inferredPay ? { paymentType: inferredPay } : {}) }
    };
  }

  let bRemain = 0, bTotal = 0, bCount = 0, aRemain = 0, aTotal = 0, aCount = 0;
  const seenCodes = new Set<string>();
  for (const pkg of pkgs) {
    if (!pkg || typeof pkg !== 'object') continue;
    const code = String(pkg.PackageCode || '').trim();
    if (code) seenCodes.add(code);
    const remain = Math.max(0, toNum(pkg.CycleRemainCapacity));
    const total = Math.max(0, toNum(pkg.CycleTotalCapacity));
    const cnt = Math.max(1, Math.floor(toNum(pkg.TotalCount)) || 1);
    if (isBaseOrPlanPackage(code)) { bRemain += remain; bTotal += total; bCount += cnt; }
    else { aRemain += remain; aTotal += total; aCount += cnt; }
  }
  const finalBTotal = bCount > 0 ? (bTotal > 0 ? bTotal : 500) : 0;
  const totalCredits = Number.isFinite(rawTotal) && rawTotal >= 0 ? round2(rawTotal) : round2(bRemain + aRemain);
  return {
    empty: false,
    quota: buildPersonalQuotaResult(labels, bCount, bRemain, finalBTotal, aCount, aRemain, aTotal, totalCredits, inferPersonalPaymentType(subCode, isPaidUser, seenCodes))
  };
}

export function parseLegacyUserResourceAccounts(pkgs: any[], labels: QuotaLabels): DetailedQuotaResult | null {
  if (!Array.isArray(pkgs) || pkgs.length === 0) return null;
  let bRemain = 0, bTotal = 0, bCount = 0, aRemain = 0, aTotal = 0, aCount = 0;
  const seenCodes = new Set<string>();
  for (const pkg of pkgs) {
    const code = String(pkg?.PackageCode || '').trim();
    if (code) seenCodes.add(code);
    const remain = Math.max(0, toNum(pkg?.CycleCapacityRemainPrecise));
    const total = Math.max(0, toNum(pkg?.CycleCapacitySizePrecise));
    if (isBaseOrPlanPackage(code, String(pkg?.PackageName || ''))) { bRemain += remain; bTotal += total; bCount++; }
    else { aRemain += remain; aTotal += total; aCount++; }
  }
  return buildPersonalQuotaResult(labels, bCount || 1, bRemain, bTotal > 0 ? bTotal : 500, aCount, aRemain, aTotal, round2(bRemain + aRemain), inferPersonalPaymentType('', false, seenCodes));
}

export function parseEnterpriseQuotaPayload(raw: any, ent: EnterpriseIdentity, labels: QuotaLabels): DetailedQuotaResult | null {
  if (!raw || typeof raw.limitNum !== 'number') return null;
  const used = typeof raw.credit === 'number' && Number.isFinite(raw.credit) ? Math.max(0, round2(raw.credit)) : 0;
  const baseMeta = {
    isEnterprise: true, quotaResetAt: parseResetTimestamp(raw.cycleResetTime ?? raw.cycleEndTime),
    enterpriseId: ent.enterpriseId, ...(ent.enterpriseName ? { enterpriseName: ent.enterpriseName } : {}),
    ...(ent.accountType ? { accountType: ent.accountType } : {}), paymentType: resolveEnterprisePaymentType(ent.accountType, ent.enterpriseId)
  };
  if (raw.limitNum === -1) {
    return {
      ...baseMeta, totalCredits: undefined, quotaUnlimited: true,
      basePackage: { title: labels.enterprise, count: 1, remain: used, total: -1, percent: 100 },
      activityPackage: { title: labels.activity, count: 0, remain: 0, total: 0, percent: 100 }
    };
  }
  const limit = Math.max(0, round2(raw.limitNum));
  const remain = Math.max(0, round2(raw.limitNum - used));
  return {
    ...baseMeta, totalCredits: remain, quotaUnlimited: false,
    basePackage: { title: labels.enterprise, count: 1, remain, total: limit, percent: clampPct(remain, limit) },
    activityPackage: { title: labels.activity, count: 0, remain: 0, total: 0, percent: 0 }
  };
}
