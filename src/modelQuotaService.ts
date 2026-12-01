import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { API_ENDPOINTS, getCodeBuddyBaseUrl, PATHS } from './constants';
import { httpRequest, HttpCompatResponse } from './httpClient';
import { withFileLockSync } from './atomicFile';
import { buildEnterpriseHeaders, extractEnterpriseInfo } from './domain';
import type { AccountStore, CodeBuddyAccount } from './accountStore';
import type { CheckinService } from './checkinService';
import {
  CooldownEvent,
  CooldownEventFile,
  ModelQuotaMeta,
  ModelQuotaSnapshot,
  loadCooldownEvents,
  pruneAndSaveCooldownEvents
} from './cooldownLogWatcher';

/**
 * CodeBuddy 5.0.0 模型免费额度进度同步与多源模型状态融合引擎（零 vscode 依赖）
 * - 多源发现候选模型与官方显示名：cloud-product-cache → genie/product.json → 历史记录 → 种子表
 * - 调用 POST /v2/chat/rate-limit/progress（20 模型/批，同账号 10s 去重，401 自动 refreshToken 重试）
 * - 统一融合 5.0.0 API 进度与 4.x/5.0.0 日志被动 6004 冷却，供卡片与状态栏单一真源消费
 * - 失败绝不伪造“模型正常”或抹掉已有有效限流记录
 */

export const FREE_QUOTA_LOW_PERCENT = 20;
export const FREE_QUOTA_BATCH_SIZE = 20;
export const FREE_QUOTA_SAME_CYCLE_TOLERANCE_MS = 120_000;
export const ACCOUNT_QUOTA_DEDUP_MS = 10_000;
const CATALOG_TTL_MS = 5 * 60 * 1000;

export const FALLBACK_FREE_MODEL_SEEDS: ReadonlyArray<readonly [string, string]> = [
  ['hy4flash-free', 'Hy4 flash'],
  ['deepseek-v4.1-flash', 'Deepseek-V4.1-Flash'],
  ['deepseek-v4-flash', 'Deepseek-V4-Flash'],
  ['hy4free', 'Hy4'],
  ['hy4-preview', 'Hy4 preview'],
  ['hy4-preview-ctrl', 'Hy4 preview'],
  ['hy3', 'Hy3'],
  ['glm-5.3', 'GLM-5.3'],
  ['glm-5.3-flash', 'GLM-5.3-Flash'],
  ['kimi-k3.1-pro', 'Kimi-K3.1-Pro'],
  ['kimi-k3-2', 'Kimi-K3'],
  ['kimi-k3-1', 'Kimi-K3'],
  ['step-5-preview', 'Step-5-Preview']
];

const IGNORED_MODEL_IDS = new Set([
  'auto', 'default', 'codewise-completions', 'codewise-default-model-v2',
  'codewise-rewrite', 'codewise-jump', 'nes-gf', 'wb-lite'
]);

const NON_CHAT_MODEL_TAGS = new Set(['text-to-image', 'image-to-image', 'text-to-video', 'image-to-video']);

export interface TrackedFreeModel {
  modelId: string;
  displayName: string;
  status: 'exhausted' | 'low' | 'normal' | 'unused';
  remainPercent: number;
  resetAt: number;
}

export interface ModelCatalog {
  modelIds: string[];
  modelNames: Record<string, string>;
}

export interface ResolvedModelStatus {
  modelId: string;
  displayName: string;
  status: 'exhausted' | 'low' | 'normal';
  remainPercent: number;
  usedPercent: number;
  resetAt: number;
  hitAt?: number;
  source: 'log' | 'api';
  sharedModels?: string[];
}

export interface AccountModelQuotaSyncResult {
  ok: boolean;
  uid: string;
  items: ModelQuotaSnapshot[];
  unsupported?: boolean;
  unauthorized?: boolean;
  skipped?: boolean;
  error?: string;
}

export interface BatchModelQuotaSyncReport {
  total: number;
  synced: number;
  skipped: number;
  unsupported: number;
  failed: number;
  errors: string[];
}

export interface ModelCatalogOptions {
  appRoot?: string;
  productCacheDir?: string;
  productJsonPaths?: string[];
  extraModelNames?: Record<string, string>;
}

export interface ModelQuotaServiceOptions {
  baseUrl?: string;
  checkinService?: Pick<CheckinService, 'tryRefreshAccountToken'>;
  appRoot?: string;
  productCacheDir?: string;
  productJsonPaths?: string[];
  catalogTtlMs?: number;
  dedupMs?: number;
}

function toNonNegativeNumber(v: unknown): number | undefined {
  const n = typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()) ? Number(v.trim()) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;
}

function resolveDomainHost(domain?: string, fallbackBase?: string): string {
  const d = String(domain || '').trim();
  if (d && d !== 'cn' && d !== 'intl' && !/^https?:\/\//i.test(d)) return d;
  if (/^https?:\/\//i.test(d)) {
    try { return new URL(d).hostname; } catch { /* ignore */ }
  }
  try { return new URL(fallbackBase || API_ENDPOINTS.CODEBUDDY_CN_BASE).hostname; } catch { return 'www.codebuddy.cn'; }
}

function isUnauthorizedResponse(res: HttpCompatResponse<any>): boolean {
  if (res.status === 401) return true;
  const code = res.data?.code;
  if (code === 401 || code === 10002) return true;
  const msg = String(res.data?.msg || res.data?.message || '');
  return /unauthorized|token.*expir|invalid.*token|not.*login|login.*expir/i.test(msg);
}

function isUnsupportedRouteResponse(res: HttpCompatResponse<any>): boolean {
  if (res.status === 404 || res.status === 405 || res.status === 501) return true;
  const code = Number(res.data?.code);
  if (code === 404 || code === 405) return true;
  const msg = String(res.data?.msg || res.data?.message || '');
  return /not\s*found|unsupported|unknown\s*endpoint/i.test(msg);
}

export function isSameQuotaCycle(resetA: number, resetB: number): boolean {
  if (!(resetA > 0) || !(resetB > 0)) return false;
  return Math.abs(resetA - resetB) <= FREE_QUOTA_SAME_CYCLE_TOLERANCE_MS;
}

/**
 * 解析单条 /v2/chat/rate-limit/progress 模型额度项
 * percent 为已使用百分比 (0..100)，reset_at 为秒级或毫秒级 epoch
 */
export function parseModelQuotaItem(raw: unknown, now: number = Date.now()): ModelQuotaSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const modelId = typeof rec.model === 'string' ? rec.model.trim() : '';
  const usedRaw = toNonNegativeNumber(rec.percent);
  const resetRaw = toNonNegativeNumber(rec.reset_at !== undefined ? rec.reset_at : rec.resetAt);
  if (!modelId || usedRaw === undefined || resetRaw === undefined) return null;

  const usedPercent = Math.min(100, Math.max(0, Math.floor(usedRaw)));
  const remainPercent = Math.max(0, 100 - usedPercent);
  const resetAt = resetRaw > 0 ? (resetRaw < 1e12 ? Math.round(resetRaw * 1000) : Math.round(resetRaw)) : 0;
  const exhausted = usedPercent >= 100;
  const sharedRaw = rec.shared_models !== undefined ? rec.shared_models : rec.sharedModels;
  const sharedModels = Array.isArray(sharedRaw)
    ? Array.from(new Set(sharedRaw.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim())))
    : undefined;

  let status: ModelQuotaSnapshot['status'];
  if (exhausted) {
    status = 'exhausted';
  } else if (usedPercent === 0 || (resetAt > 0 && resetAt <= now)) {
    status = 'unused';
  } else if (remainPercent <= FREE_QUOTA_LOW_PERCENT) {
    status = 'low';
  } else {
    status = 'normal';
  }

  return {
    modelId,
    usedPercent,
    remainPercent,
    resetAt,
    exhausted,
    status,
    ...(sharedModels && sharedModels.length > 0 ? { sharedModels } : {}),
    updatedAt: now
  };
}

/**
 * 校验并解析 /v2/chat/rate-limit/progress 响应体；结构不合法必须抛错而非假装空列表
 * 注意：Go 后端在该批模型均无每日限额配置时会序列化 nil slice 为 {"code":0,"data":{"models":null}}，属合法空列表
 */
export function parseModelQuotaResponse(
  requestedModelIds: string[],
  payload: unknown,
  now: number = Date.now()
): ModelQuotaSnapshot[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('模型免费额度接口返回体格式异常');
  }
  const obj = payload as Record<string, any>;
  const hasDataObj = Boolean(obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data));
  const rawModels = hasDataObj ? obj.data.models : undefined;
  if (obj.code !== 0 || !hasDataObj || (rawModels !== null && !Array.isArray(rawModels))) {
    throw new Error(`模型免费额度接口返回异常: code=${String(obj.code)} msg=${String(obj.msg || obj.message || '')}`);
  }
  const models: unknown[] = Array.isArray(rawModels) ? rawModels : [];
  const allowed = new Set(requestedModelIds.map((m) => m.toLowerCase()));
  const out: ModelQuotaSnapshot[] = [];
  for (const item of models) {
    const parsed = parseModelQuotaItem(item, now);
    if (!parsed) continue;
    if (allowed.size === 0 || allowed.has(parsed.modelId.toLowerCase())) {
      out.push(parsed);
    }
  }
  return out;
}

function collectPriorityFreeModelsFromConfig(
  parsed: any,
  modelIds: Set<string>,
  modelNames: Record<string, string>
): void {
  const root = parsed?.data || parsed?.configuration || parsed;
  if (!root || typeof root !== 'object') return;

  // 1. ModelRateLimitCap.lines 中的免费轨模型（最高优先级，必定存在每日免费额度）
  const lines = root?.productFeaturesConfig?.ModelRateLimitCap?.lines;
  if (Array.isArray(lines)) {
    for (const line of lines) {
      if (!line || typeof line !== 'object') continue;
      const freeId = typeof line.freeId === 'string' ? line.freeId.trim() : '';
      if (!freeId || IGNORED_MODEL_IDS.has(freeId.toLowerCase())) continue;
      modelIds.add(freeId);
      const disp = typeof line.displayName === 'string' ? line.displayName.trim() : '';
      if (disp && !modelNames[freeId]) modelNames[freeId] = disp;
    }
  }

  // 2. modelPromotions 中标注 factor===0 或限免/免费活动的模型
  const promos = root?.modelPromotions;
  if (Array.isArray(promos)) {
    for (const p of promos) {
      if (!p || typeof p !== 'object' || p.enabled === false) continue;
      const isFreePromo =
        p?.discount?.factor === 0 ||
        /免费|限免|free/i.test(String(p?.badge?.label || '')) ||
        /免费额度|free\s*quota/i.test(String(p?.hover?.textZh || p?.hover?.textEn || ''));
      if (!isFreePromo || !Array.isArray(p.modelIds)) continue;
      for (const rawId of p.modelIds) {
        const id = typeof rawId === 'string' ? rawId.trim() : '';
        if (!id || id.startsWith('custom-local:') || IGNORED_MODEL_IDS.has(id.toLowerCase())) continue;
        modelIds.add(id);
      }
    }
  }
}

function collectModelsFromArray(
  rawModels: unknown,
  modelIds: Set<string>,
  modelNames: Record<string, string>
): void {
  if (!Array.isArray(rawModels)) return;
  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, any>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id || id.startsWith('custom-local:')) continue;
    if (rec.vendor === 'user' || rec.configurable === true || rec.disabled === true) continue;
    if (IGNORED_MODEL_IDS.has(id.toLowerCase())) continue;
    if (Array.isArray(rec.tags) && rec.tags.some((tg: unknown) => typeof tg === 'string' && NON_CHAT_MODEL_TAGS.has(tg.toLowerCase()))) {
      continue;
    }
    modelIds.add(id);
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (name && !modelNames[id]) modelNames[id] = name;
  }
}

function defaultProductJsonCandidates(appRoot?: string): string[] {
  const out: string[] = [];
  if (appRoot) {
    out.push(path.join(appRoot, 'extensions', 'genie', 'product.json'));
  }
  for (const mainJs of PATHS.CANDIDATE_MAIN_JS_PATHS || []) {
    if (!mainJs) continue;
    const appDir = path.dirname(path.dirname(mainJs));
    out.push(path.join(appDir, 'extensions', 'genie', 'product.json'));
  }
  return Array.from(new Set(out));
}

/**
 * 多源模型目录发现：
 * 1. CodeBuddy 5.0.0 在线配置缓存 (cloud-product-cache/*.json，按最新 mtime)
 * 2. 宿主内置 extensions/genie/product.json
 * 3. 历史已记录的 modelNames
 * 4. 内置免费模型种子表（兜底防零发现）
 */
export function discoverModelCatalog(options: ModelCatalogOptions = {}): ModelCatalog {
  const modelIds = new Set<string>();
  const modelNames: Record<string, string> = {};

  // 1. 在线 cloud-product-cache（最新在线模型清单）
  const cacheDir = options.productCacheDir ?? path.join(PATHS.EXTENSION_DATA_DIR, 'Public', 'cloud-product-cache');
  try {
    if (cacheDir && fs.existsSync(cacheDir)) {
      const files = fs.readdirSync(cacheDir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => {
          const full = path.join(cacheDir, f);
          try { return { full, mtimeMs: fs.statSync(full).mtimeMs }; } catch { return null; }
        })
        .filter((x): x is { full: string; mtimeMs: number } => Boolean(x))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const f of files.slice(0, 3)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(f.full, 'utf8'));
          collectPriorityFreeModelsFromConfig(parsed, modelIds, modelNames);
          const models = parsed?.data?.models || parsed?.configuration?.models || parsed?.models;
          collectModelsFromArray(models, modelIds, modelNames);
          if (modelIds.size > 0) break;
        } catch {
          // 跳过单份异常缓存
        }
      }
    }
  } catch {
    // 忽略目录不可读
  }

  // 2. 宿主内置 product.json
  const productPaths = options.productJsonPaths ?? defaultProductJsonCandidates(options.appRoot);
  for (const p of productPaths) {
    try {
      if (!p || !fs.existsSync(p)) continue;
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      collectModelsFromArray(parsed?.models, modelIds, modelNames);
      break;
    } catch {
      // 尝试下一个候选路径
    }
  }

  // 3. 历史已记录模型名
  if (options.extraModelNames) {
    for (const [id, name] of Object.entries(options.extraModelNames)) {
      const cleanId = id.trim();
      if (!cleanId || cleanId.startsWith('custom-local:') || IGNORED_MODEL_IDS.has(cleanId.toLowerCase())) continue;
      modelIds.add(cleanId);
      if (name && !modelNames[cleanId]) modelNames[cleanId] = name;
    }
  }

  // 4. 兜底免费模型种子（始终补齐未覆盖的常见免费模型 ID 与规范名）
  for (const [id, name] of FALLBACK_FREE_MODEL_SEEDS) {
    modelIds.add(id);
    if (!modelNames[id]) modelNames[id] = name;
  }

  return { modelIds: Array.from(modelIds), modelNames };
}

function statusPriority(status: ResolvedModelStatus['status']): number {
  if (status === 'exhausted') return 0;
  if (status === 'low') return 1;
  return 2;
}

export function modelQuotaAccountKey(uid: string, enterpriseId?: string): string {
  const cleanUid = String(uid || '').trim();
  const cleanEnt = String(enterpriseId || '').trim();
  return cleanEnt ? `${cleanUid}:${cleanEnt}` : cleanUid;
}

/**
 * 单一真源：融合某账号的被动 6004 冷却记录 (byUid) 与 API 免费额度快照 (quotaByUid)
 * - 个人号与企业号按 (uid, enterpriseId) 隔离，防止同 UID 串号覆写
 * - 过滤已过期与未消耗 (100%)
 * - 同限流周期内被动 6004 优先，避免被滞后 API 覆盖；新周期已恢复则以 API 为准
 * - 按 sharedModels 对同额度池模型去重，避免卡片重复刷行
 */
export function resolveAccountModelStatuses(
  file: CooldownEventFile | null | undefined,
  uid: string,
  now: number = Date.now(),
  enterpriseId?: string
): ResolvedModelStatus[] {
  if (!file || !uid) return [];
  const nameMap = file.modelNames || {};
  const scopeKey = modelQuotaAccountKey(uid, enterpriseId);
  const logMap: Record<string, CooldownEvent> = (file.byUid && (file.byUid[scopeKey] || (!enterpriseId ? file.byUid[uid] : undefined))) || {};
  const apiMap: Record<string, ModelQuotaSnapshot> = (file.quotaByUid && file.quotaByUid[scopeKey]) || {};

  const allModelIds = new Set<string>([...Object.keys(logMap), ...Object.keys(apiMap)]);
  const merged = new Map<string, ResolvedModelStatus>();

  for (const modelId of allModelIds) {
    const logEv = logMap[modelId];
    const apiEv = apiMap[modelId];
    const hasActiveLog = Boolean(logEv && logEv.resetAt > now);
    const apiExpired = Boolean(apiEv && apiEv.resetAt > 0 && apiEv.resetAt <= now);
    const hasValidApi = Boolean(apiEv && !apiExpired);

    let chosen: ResolvedModelStatus | null = null;
    if (hasActiveLog && logEv) {
      const apiRecoveredNewCycle =
        hasValidApi &&
        apiEv &&
        !apiEv.exhausted &&
        apiEv.updatedAt > logEv.hitAt &&
        apiEv.remainPercent > 0 &&
        !isSameQuotaCycle(apiEv.resetAt, logEv.resetAt);

      if (apiRecoveredNewCycle && apiEv) {
        if (apiEv.status !== 'unused' && apiEv.remainPercent < 100) {
          chosen = {
            modelId,
            displayName: nameMap[modelId] || modelId,
            status: apiEv.status === 'low' ? 'low' : 'normal',
            remainPercent: apiEv.remainPercent,
            usedPercent: apiEv.usedPercent,
            resetAt: apiEv.resetAt,
            source: 'api',
            sharedModels: apiEv.sharedModels
          };
        }
      } else {
        chosen = {
          modelId,
          displayName: nameMap[modelId] || modelId,
          status: 'exhausted',
          remainPercent: 0,
          usedPercent: 100,
          resetAt: logEv.resetAt,
          hitAt: logEv.hitAt,
          source: 'log',
          sharedModels: apiEv?.sharedModels
        };
      }
    } else if (hasValidApi && apiEv) {
      if (apiEv.exhausted || apiEv.remainPercent <= 0) {
        if (apiEv.resetAt > now || apiEv.resetAt === 0) {
          chosen = {
            modelId,
            displayName: nameMap[modelId] || modelId,
            status: 'exhausted',
            remainPercent: 0,
            usedPercent: 100,
            resetAt: apiEv.resetAt,
            source: 'api',
            sharedModels: apiEv.sharedModels
          };
        }
      } else if (apiEv.status !== 'unused' && apiEv.remainPercent < 100) {
        chosen = {
          modelId,
          displayName: nameMap[modelId] || modelId,
          status: apiEv.remainPercent <= FREE_QUOTA_LOW_PERCENT ? 'low' : 'normal',
          remainPercent: apiEv.remainPercent,
          usedPercent: apiEv.usedPercent,
          resetAt: apiEv.resetAt,
          source: 'api',
          sharedModels: apiEv.sharedModels
        };
      }
    }

    if (chosen) merged.set(modelId, chosen);
  }

  // 同额度池 (sharedModels) 去重：按优先级从高到低保留，去掉被已保留项共享覆盖的重复条目
  const sorted = Array.from(merged.values()).sort((a, b) => {
    const pDiff = statusPriority(a.status) - statusPriority(b.status);
    if (pDiff !== 0) return pDiff;
    if (a.remainPercent !== b.remainPercent) return a.remainPercent - b.remainPercent;
    return (a.resetAt || Number.MAX_SAFE_INTEGER) - (b.resetAt || Number.MAX_SAFE_INTEGER);
  });

  const result: ResolvedModelStatus[] = [];
  const coveredLower = new Set<string>();
  const seenDisplayKey = new Set<string>();
  for (const item of sorted) {
    const lowerId = item.modelId.toLowerCase();
    if (coveredLower.has(lowerId)) continue;
    const sharesWithCovered = (item.sharedModels || []).some((m) => coveredLower.has(m.toLowerCase()));
    if (sharesWithCovered) continue;
    const dispKey = `${item.displayName.toLowerCase()}|${item.status}|${item.remainPercent}|${Math.floor((item.resetAt || 0) / 60000)}`;
    if (seenDisplayKey.has(dispKey)) continue;

    result.push(item);
    seenDisplayKey.add(dispKey);
    coveredLower.add(lowerId);
    for (const sm of item.sharedModels || []) coveredLower.add(sm.toLowerCase());
  }
  return result;
}

/** 提取某账号由服务端标记为带每日/免费上限的模型全集（含 100% 满额，按 sharedModels 与同名去重） */
export function resolveAccountTrackedFreeModels(
  file: CooldownEventFile | null | undefined,
  uid: string,
  now: number = Date.now(),
  enterpriseId?: string
): TrackedFreeModel[] {
  if (!file || !uid) return [];
  const nameMap = file.modelNames || {};
  const apiMap = (file.quotaByUid && file.quotaByUid[modelQuotaAccountKey(uid, enterpriseId)]) || {};
  const entries = Object.values(apiMap).filter((s) => Boolean(s && s.modelId));
  if (entries.length === 0) return [];

  const rank = (s: ModelQuotaSnapshot): number => {
    if (s.exhausted || s.status === 'exhausted') return 0;
    if (s.status === 'low') return 1;
    if (s.status === 'normal' && s.remainPercent < 100 && !(s.resetAt > 0 && s.resetAt <= now)) return 2;
    return 3;
  };
  const sorted = [...entries].sort((a, b) =>
    rank(a) - rank(b) || a.remainPercent - b.remainPercent || (nameMap[a.modelId] || a.modelId).localeCompare(nameMap[b.modelId] || b.modelId)
  );

  const out: TrackedFreeModel[] = [];
  const coveredLower = new Set<string>();
  const seenNames = new Set<string>();
  for (const snap of sorted) {
    const lowerId = snap.modelId.toLowerCase();
    if (coveredLower.has(lowerId) || (snap.sharedModels || []).some((m) => coveredLower.has(m.toLowerCase()))) continue;
    const expired = snap.resetAt > 0 && snap.resetAt <= now;
    const status: TrackedFreeModel['status'] = expired ? 'unused'
      : (snap.exhausted || snap.remainPercent <= 0) ? 'exhausted'
      : (snap.status === 'unused' || snap.remainPercent >= 100) ? 'unused'
      : (snap.remainPercent <= FREE_QUOTA_LOW_PERCENT ? 'low' : 'normal');
    const remainPercent = status === 'unused' ? 100 : (status === 'exhausted' ? 0 : snap.remainPercent);
    const displayName = nameMap[snap.modelId] || snap.modelId;
    const nameKey = `${displayName.toLowerCase()}|${status}|${remainPercent}`;
    if (seenNames.has(nameKey)) continue;
    out.push({ modelId: snap.modelId, displayName, status, remainPercent, resetAt: expired ? 0 : snap.resetAt });
    seenNames.add(nameKey);
    coveredLower.add(lowerId);
    for (const sm of snap.sharedModels || []) coveredLower.add(sm.toLowerCase());
  }
  return out;
}

/** 读取某账号的模型免费额度同步元信息（Fail-Closed 展示同步异常） */
export function resolveAccountModelQuotaMeta(
  file: CooldownEventFile | null | undefined,
  uid: string,
  enterpriseId?: string
): ModelQuotaMeta | null {
  if (!file || !uid || !file.quotaMetaByUid) return null;
  return file.quotaMetaByUid[modelQuotaAccountKey(uid, enterpriseId)] || null;
}

export class ModelQuotaService extends EventEmitter {
  private baseUrl?: string;
  private checkinService?: Pick<CheckinService, 'tryRefreshAccountToken'>;
  private appRoot?: string;
  private productCacheDir?: string;
  private productJsonPaths?: string[];
  private catalogTtlMs: number;
  private dedupMs: number;

  private cachedCatalog: { at: number; data: ModelCatalog } | null = null;
  private inFlightByUid = new Map<string, Promise<AccountModelQuotaSyncResult>>();
  private lastSyncedByUid = new Map<string, { at: number; res: AccountModelQuotaSyncResult }>();

  constructor(options: ModelQuotaServiceOptions = {}) {
    super();
    this.baseUrl = options.baseUrl ? options.baseUrl.replace(/\/+$/, '') : undefined;
    this.checkinService = options.checkinService;
    this.appRoot = options.appRoot;
    this.productCacheDir = options.productCacheDir;
    this.productJsonPaths = options.productJsonPaths;
    this.catalogTtlMs = options.catalogTtlMs ?? CATALOG_TTL_MS;
    this.dedupMs = options.dedupMs ?? ACCOUNT_QUOTA_DEDUP_MS;
  }

  public getCatalog(forceRefresh: boolean = false): ModelCatalog {
    const now = Date.now();
    if (!forceRefresh && this.cachedCatalog && now - this.cachedCatalog.at < this.catalogTtlMs) {
      return this.cachedCatalog.data;
    }
    let extraModelNames: Record<string, string> | undefined;
    try {
      extraModelNames = loadCooldownEvents().modelNames;
    } catch {
      // 文件损坏时不阻断目录发现
    }
    const data = discoverModelCatalog({
      appRoot: this.appRoot,
      productCacheDir: this.productCacheDir,
      productJsonPaths: this.productJsonPaths,
      extraModelNames
    });
    this.cachedCatalog = { at: now, data };
    return data;
  }

  private resolveEndpointBase(domain?: string): string {
    if (this.baseUrl) return this.baseUrl;
    return getCodeBuddyBaseUrl(domain).replace(/\/+$/, '');
  }

  private async fetchBatches(
    account: CodeBuddyAccount,
    modelIds: string[]
  ): Promise<{ items: ModelQuotaSnapshot[]; unauthorized?: boolean; unsupported?: boolean; error?: string }> {
    const base = this.resolveEndpointBase(account.domain);
    const url = base + API_ENDPOINTS.CHAT_RATE_LIMIT_PROGRESS;
    const headers: Record<string, string> = {
      'Authorization': 'Bearer ' + account.accessToken,
      'X-User-Id': account.uid,
      'X-Domain': resolveDomainHost(account.domain, base),
      ...buildEnterpriseHeaders(account),
      'Content-Type': 'application/json'
    };

    const collected: ModelQuotaSnapshot[] = [];
    const now = Date.now();
    for (let i = 0; i < modelIds.length; i += FREE_QUOTA_BATCH_SIZE) {
      const batch = modelIds.slice(i, i + FREE_QUOTA_BATCH_SIZE);
      let res: HttpCompatResponse<any>;
      try {
        res = await httpRequest<any>(url, {
          method: 'POST',
          headers,
          body: { models: batch },
          timeout: 6000,
          retries: 1
        });
      } catch (err: any) {
        return { items: [], error: err?.message || String(err) };
      }

      if (isUnauthorizedResponse(res)) {
        return { items: [], unauthorized: true, error: res.data?.msg || `HTTP ${res.status}` };
      }
      if (isUnsupportedRouteResponse(res)) {
        return { items: [], unsupported: true, error: `HTTP ${res.status}` };
      }
      if (res.status !== 200) {
        return { items: [], error: res.data?.msg || `HTTP ${res.status}` };
      }
      try {
        collected.push(...parseModelQuotaResponse(batch, res.data, now));
      } catch (err: any) {
        return { items: [], error: err?.message || String(err) };
      }
    }

    return { items: collected };
  }

  private persistAccountQuota(
    scopeKey: string,
    items: ModelQuotaSnapshot[] | null,
    modelNames: Record<string, string>,
    meta: ModelQuotaMeta
  ): void {
    withFileLockSync(PATHS.COOLDOWN_EVENTS_FILE, () => {
      const file = loadCooldownEvents();
      file.modelNames = { ...modelNames, ...file.modelNames };
      file.quotaByUid = file.quotaByUid || {};
      file.quotaMetaByUid = file.quotaMetaByUid || {};
      file.quotaMetaByUid[scopeKey] = meta;

      if (items !== null) {
        const nextMap: Record<string, ModelQuotaSnapshot> = {};
        for (const snap of items) {
          nextMap[snap.modelId] = snap;
          const existingLog = file.byUid[scopeKey]?.[snap.modelId];
          if (
            existingLog &&
            !snap.exhausted &&
            snap.remainPercent > 0 &&
            snap.updatedAt > existingLog.hitAt &&
            !isSameQuotaCycle(snap.resetAt, existingLog.resetAt)
          ) {
            delete file.byUid[scopeKey][snap.modelId];
            if (Object.keys(file.byUid[scopeKey]).length === 0) delete file.byUid[scopeKey];
          }
        }
        if (Object.keys(nextMap).length > 0) {
          file.quotaByUid[scopeKey] = nextMap;
        } else {
          delete file.quotaByUid[scopeKey];
        }
      }

      pruneAndSaveCooldownEvents(file);
    });
    this.emit('change', { scopeKey });
  }

  public async syncAccount(
    account: CodeBuddyAccount,
    store?: AccountStore,
    options: { force?: boolean } = {}
  ): Promise<AccountModelQuotaSyncResult> {
    const uid = String(account?.uid || '').trim();
    if (!uid || !account.accessToken || account.status === 'disabled') {
      return { ok: false, uid, items: [], skipped: true };
    }
    const entId = extractEnterpriseInfo(account).enterpriseId || '';
    const scopeKey = modelQuotaAccountKey(uid, entId);

    const now = Date.now();
    if (!options.force && this.dedupMs > 0) {
      const cached = this.lastSyncedByUid.get(scopeKey);
      if (cached && now - cached.at < this.dedupMs) {
        return cached.res;
      }
    }

    const inflight = this.inFlightByUid.get(scopeKey);
    if (inflight) return inflight;

    const task = this.executeSyncAccount(account, scopeKey, store).finally(() => {
      if (this.inFlightByUid.get(scopeKey) === task) this.inFlightByUid.delete(scopeKey);
    });
    this.inFlightByUid.set(scopeKey, task);
    const res = await task;
    if (res.ok || res.unsupported) {
      this.lastSyncedByUid.set(scopeKey, { at: Date.now(), res });
    }
    return res;
  }

  private async executeSyncAccount(
    account: CodeBuddyAccount,
    scopeKey: string,
    store?: AccountStore
  ): Promise<AccountModelQuotaSyncResult> {
    const uid = account.uid;
    let working = account;
    let refreshedInCycle = false;

    if (
      working.expiresAt &&
      working.expiresAt <= Date.now() + 60_000 &&
      working.refreshToken &&
      this.checkinService
    ) {
      const refreshed = await this.checkinService.tryRefreshAccountToken(working, store);
      if (refreshed) {
        working = refreshed;
        refreshedInCycle = true;
      }
    }

    const catalog = this.getCatalog(false);
    let outcome = await this.fetchBatches(working, catalog.modelIds);

    if (outcome.unauthorized && !refreshedInCycle && working.refreshToken && this.checkinService) {
      const refreshed = await this.checkinService.tryRefreshAccountToken(working, store);
      if (refreshed) {
        working = refreshed;
        outcome = await this.fetchBatches(working, catalog.modelIds);
      }
    }

    if (outcome.unsupported) {
      try {
        this.persistAccountQuota(scopeKey, null, catalog.modelNames, {
          updatedAt: Date.now(),
          source: 'api',
          unsupported: true
        });
      } catch {
        // 落盘异常不向上静默伪造成功，但保留原 unsupported 结论
      }
      return { ok: false, uid, items: [], unsupported: true, error: outcome.error };
    }

    if (outcome.error || outcome.unauthorized) {
      // 拉取失败：严禁清空已有有效快照或 6004 记录
      try {
        this.persistAccountQuota(scopeKey, null, catalog.modelNames, {
          updatedAt: Date.now(),
          source: 'api',
          error: outcome.error || 'unauthorized'
        });
      } catch {
        // 忽略次级元数据写失败
      }
      return {
        ok: false,
        uid,
        items: [],
        unauthorized: outcome.unauthorized,
        error: outcome.error || 'unauthorized'
      };
    }

    try {
      this.persistAccountQuota(scopeKey, outcome.items, catalog.modelNames, {
        updatedAt: Date.now(),
        source: 'api'
      });
    } catch (err: any) {
      return { ok: false, uid, items: outcome.items, error: err?.message || String(err) };
    }

    return { ok: true, uid, items: outcome.items };
  }

  public async syncAccounts(
    accounts: CodeBuddyAccount[],
    store?: AccountStore,
    options: { force?: boolean; delayMs?: number } = {}
  ): Promise<BatchModelQuotaSyncReport> {
    const report: BatchModelQuotaSyncReport = {
      total: accounts.length,
      synced: 0,
      skipped: 0,
      unsupported: 0,
      failed: 0,
      errors: []
    };
    const delayMs = options.delayMs ?? 150;
    const seenUids = new Set<string>();

    for (const acc of accounts) {
      if (acc.status === 'disabled' || (acc.status === 'expired' && !acc.refreshToken) || !acc.uid || !acc.accessToken) {
        report.skipped++;
        continue;
      }
      const key = `${acc.uid}:${extractEnterpriseInfo(acc).enterpriseId || 'personal'}`;
      if (seenUids.has(key)) {
        report.skipped++;
        continue;
      }
      seenUids.add(key);

      const res = await this.syncAccount(acc, store, { force: options.force });
      if (res.skipped) report.skipped++;
      else if (res.ok) report.synced++;
      else if (res.unsupported) report.unsupported++;
      else {
        report.failed++;
        const label = acc.displayName || acc.nickname || acc.email || acc.id;
        report.errors.push(`${label}: ${res.error || 'unknown'}`);
      }
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    }

    return report;
  }
}
