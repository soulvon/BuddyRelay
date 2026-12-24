import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { API_ENDPOINTS, getCodeBuddyBaseUrl, PATHS } from './constants';
import { httpRequest, HttpCompatResponse } from './httpClient';
import { withFileLockSync } from './atomicFile';
import { buildAuthHeaders, extractEnterpriseInfo, isUnauthorizedResponse, mapWithConcurrency } from './domain';
import type { AccountStore, CodeBuddyAccount } from './accountStore';
import type { CheckinService } from './checkinService';
import {
  CooldownEvent,
  CooldownEventFile,
  ModelQuotaMeta,
  ModelQuotaSnapshot,
  isValidModelDisplayName,
  loadCooldownEvents,
  pruneAndSaveCooldownEvents,
  sanitizeModelNames
} from './cooldownLogWatcher';

/**
 * CodeBuddy 5.0.0 模型免费额度进度同步与多源模型状态融合引擎（零 vscode 依赖）
 * - 有界并发拉取 + 批量合并单次写盘，消除逐号串行等待与高频锁写
 */
export const FREE_QUOTA_LOW_PERCENT = 20;
export const FREE_QUOTA_BATCH_SIZE = 20;
export const FREE_QUOTA_SAME_CYCLE_TOLERANCE_MS = 120_000;
export const ACCOUNT_QUOTA_DEDUP_MS = 10_000;
const CATALOG_TTL_MS = 5 * 60 * 1000;
const DEFAULT_SYNC_CONCURRENCY = 6;

export const FALLBACK_FREE_MODEL_SEEDS: ReadonlyArray<readonly [string, string]> = [
  ['hy4flash-free', 'Hy4 flash'], ['deepseek-v4.1-flash', 'Deepseek-V4.1-Flash'], ['deepseek-v4-flash', 'Deepseek-V4-Flash'],
  ['hy4free', 'Hy4'], ['hy4-preview', 'Hy4 preview'], ['hy4-preview-ctrl', 'Hy4 preview'], ['hy3', 'Hy3'],
  ['glm-5.3', 'GLM-5.3'], ['glm-5.3-flash', 'GLM-5.3-Flash'],
  ['kimi-k3.1-pro', 'Kimi-K3.1-Pro'], ['kimi-k3-2', 'Kimi-K3'], ['kimi-k3-1', 'Kimi-K3'], ['step-5-preview', 'Step-5-Preview']
];

const IGNORED_MODEL_IDS = new Set([
  'auto', 'default', 'codewise-completions', 'codewise-default-model-v2', 'codewise-rewrite', 'codewise-jump', 'nes-gf', 'wb-lite'
]);
const NON_CHAT_MODEL_TAGS = new Set(['text-to-image', 'image-to-image', 'text-to-video', 'image-to-video']);

export interface TrackedFreeModel { modelId: string; displayName: string; status: 'exhausted' | 'low' | 'normal' | 'unused'; remainPercent: number; resetAt: number; }
export interface ModelCatalog { modelIds: string[]; modelNames: Record<string, string>; }
export interface ResolvedModelStatus {
  modelId: string; displayName: string; status: 'exhausted' | 'low' | 'normal';
  remainPercent: number; usedPercent: number; resetAt: number; hitAt?: number; source: 'log' | 'api'; sharedModels?: string[];
}
export interface AccountModelQuotaSyncResult {
  ok: boolean; uid: string; items: ModelQuotaSnapshot[]; unsupported?: boolean; unauthorized?: boolean; skipped?: boolean; error?: string;
}
export interface BatchModelQuotaSyncReport { total: number; synced: number; skipped: number; unsupported: number; failed: number; errors: string[]; }
export interface ModelCatalogOptions { appRoot?: string; productCacheDir?: string; harnessProductDir?: string; productJsonPaths?: string[]; extraModelNames?: Record<string, string>; }
export interface ModelQuotaServiceOptions {
  baseUrl?: string; checkinService?: Pick<CheckinService, 'tryRefreshAccountToken'>;
  appRoot?: string; productCacheDir?: string; productJsonPaths?: string[]; catalogTtlMs?: number; dedupMs?: number;
}

interface PendingQuotaWrite { scopeKey: string; items: ModelQuotaSnapshot[] | null; meta: ModelQuotaMeta; }

function toNonNegativeNumber(v: unknown): number | undefined {
  const n = typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()) ? Number(v.trim()) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;
}

function isUnsupportedRouteResponse(res: HttpCompatResponse<any>): boolean {
  if (res.status === 404 || res.status === 405 || res.status === 501) return true;
  const code = Number(res.data?.code);
  return code === 404 || code === 405 || /not\s*found|unsupported|unknown\s*endpoint/i.test(String(res.data?.msg || res.data?.message || ''));
}

export const isSameQuotaCycle = (resetA: number, resetB: number): boolean =>
  resetA > 0 && resetB > 0 && Math.abs(resetA - resetB) <= FREE_QUOTA_SAME_CYCLE_TOLERANCE_MS;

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

  const status: ModelQuotaSnapshot['status'] = exhausted ? 'exhausted'
    : (usedPercent === 0 || (resetAt > 0 && resetAt <= now)) ? 'unused'
    : remainPercent <= FREE_QUOTA_LOW_PERCENT ? 'low' : 'normal';

  return { modelId, usedPercent, remainPercent, resetAt, exhausted, status, ...(sharedModels?.length ? { sharedModels } : {}), updatedAt: now };
}

export function parseModelQuotaResponse(requestedModelIds: string[], payload: unknown, now: number = Date.now()): ModelQuotaSnapshot[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('模型免费额度接口返回体格式异常');
  const obj = payload as Record<string, any>;
  const hasDataObj = Boolean(obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data));
  const rawModels = hasDataObj ? obj.data.models : undefined;
  if (obj.code !== 0 || !hasDataObj || (rawModels !== null && !Array.isArray(rawModels))) {
    throw new Error(`模型免费额度接口返回异常: code=${String(obj.code)} msg=${String(obj.msg || obj.message || '')}`);
  }
  const allowed = new Set(requestedModelIds.map((m) => m.toLowerCase()));
  const out: ModelQuotaSnapshot[] = [];
  for (const item of Array.isArray(rawModels) ? rawModels : []) {
    const parsed = parseModelQuotaItem(item, now);
    if (parsed && (allowed.size === 0 || allowed.has(parsed.modelId.toLowerCase()))) out.push(parsed);
  }
  return out;
}

function collectPriorityFreeModelsFromConfig(parsed: any, modelIds: Set<string>, modelNames: Record<string, string>): void {
  const root = parsed?.data || parsed?.configuration || parsed;
  if (!root || typeof root !== 'object') return;
  for (const line of Array.isArray(root?.productFeaturesConfig?.ModelRateLimitCap?.lines) ? root.productFeaturesConfig.ModelRateLimitCap.lines : []) {
    const freeId = typeof line?.freeId === 'string' ? line.freeId.trim() : '';
    if (!freeId || IGNORED_MODEL_IDS.has(freeId.toLowerCase())) continue;
    modelIds.add(freeId);
    const disp = typeof line.displayName === 'string' ? line.displayName.trim() : '';
    if (disp && !modelNames[freeId]) modelNames[freeId] = disp;
  }
  for (const p of Array.isArray(root?.modelPromotions) ? root.modelPromotions : []) {
    if (!p || typeof p !== 'object' || p.enabled === false || !Array.isArray(p.modelIds)) continue;
    const isFree = p?.discount?.factor === 0 || /免费|限免|free/i.test(String(p?.badge?.label || '')) || /免费额度|free\s*quota/i.test(String(p?.hover?.textZh || p?.hover?.textEn || ''));
    if (!isFree) continue;
    for (const rawId of p.modelIds) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (id && !id.startsWith('custom-local:') && !IGNORED_MODEL_IDS.has(id.toLowerCase())) modelIds.add(id);
    }
  }
}

function collectModelsFromArray(rawModels: unknown, modelIds: Set<string>, modelNames: Record<string, string>): void {
  if (!Array.isArray(rawModels)) return;
  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, any>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id || id.startsWith('custom-local:') || rec.vendor === 'user' || rec.configurable === true || rec.disabled === true || IGNORED_MODEL_IDS.has(id.toLowerCase())) continue;
    if (Array.isArray(rec.tags) && rec.tags.some((tg: unknown) => typeof tg === 'string' && NON_CHAT_MODEL_TAGS.has(tg.toLowerCase()))) continue;
    modelIds.add(id);
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (name && !modelNames[id]) modelNames[id] = name;
  }
}

export function discoverModelCatalog(options: ModelCatalogOptions = {}): ModelCatalog {
  const modelIds = new Set<string>();
  const modelNames: Record<string, string> = {};

  const cacheDirs = [
    options.productCacheDir ?? path.join(PATHS.EXTENSION_DATA_DIR, 'Public', 'cloud-product-cache'),
    options.harnessProductDir ?? path.join(PATHS.EXTENSION_DATA_DIR, 'Public', 'agent-harness', 'product')
  ];
  for (const cacheDir of cacheDirs) {
    try {
      if (!cacheDir || !fs.existsSync(cacheDir)) continue;
      const files = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.json'))
        .map((f) => { const full = path.join(cacheDir, f); try { return { full, mtimeMs: fs.statSync(full).mtimeMs }; } catch { return null; } })
        .filter((x): x is { full: string; mtimeMs: number } => Boolean(x))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const f of files.slice(0, 3)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(f.full, 'utf8'));
          const prevCount = modelIds.size;
          collectPriorityFreeModelsFromConfig(parsed, modelIds, modelNames);
          collectModelsFromArray(parsed?.data?.models || parsed?.configuration?.models || parsed?.models, modelIds, modelNames);
          if (modelIds.size > prevCount) break;
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  const productPaths = options.productJsonPaths ?? Array.from(new Set([
    ...(options.appRoot ? [path.join(options.appRoot, 'extensions', 'genie', 'product.json')] : []),
    ...(PATHS.CANDIDATE_MAIN_JS_PATHS || []).filter(Boolean).map((m) => path.join(path.dirname(path.dirname(m)), 'extensions', 'genie', 'product.json'))
  ]));
  for (const p of productPaths) {
    try {
      if (!p || !fs.existsSync(p)) continue;
      collectModelsFromArray(JSON.parse(fs.readFileSync(p, 'utf8'))?.models, modelIds, modelNames);
      break;
    } catch { /* ignore */ }
  }

  if (options.extraModelNames) {
    for (const [id, name] of Object.entries(options.extraModelNames)) {
      const cleanId = id.trim();
      if (!cleanId || cleanId.startsWith('custom-local:') || IGNORED_MODEL_IDS.has(cleanId.toLowerCase())) continue;
      modelIds.add(cleanId);
      if (isValidModelDisplayName(name) && !modelNames[cleanId]) modelNames[cleanId] = name.trim();
    }
  }
  for (const [id, name] of FALLBACK_FREE_MODEL_SEEDS) { modelIds.add(id); if (!modelNames[id]) modelNames[id] = name; }
  return { modelIds: Array.from(modelIds), modelNames: sanitizeModelNames(modelNames) };
}

const statusPriority = (s: ResolvedModelStatus['status']): number => (s === 'exhausted' ? 0 : s === 'low' ? 1 : 2);
export const modelQuotaAccountKey = (uid: string, enterpriseId?: string): string => {
  const u = String(uid || '').trim();
  const e = String(enterpriseId || '').trim();
  return e ? `${u}:${e}` : u;
};

export function resolveAccountModelStatuses(
  file: CooldownEventFile | null | undefined, uid: string, now: number = Date.now(), enterpriseId?: string
): ResolvedModelStatus[] {
  if (!file || !uid) return [];
  const nameMap = file.modelNames || {};
  const scopeKey = modelQuotaAccountKey(uid, enterpriseId);
  const logMap: Record<string, CooldownEvent> = (file.byUid && (file.byUid[scopeKey] || (!enterpriseId ? file.byUid[uid] : undefined))) || {};
  const apiMap: Record<string, ModelQuotaSnapshot> = (file.quotaByUid && file.quotaByUid[scopeKey]) || {};
  const merged = new Map<string, ResolvedModelStatus>();

  for (const modelId of new Set([...Object.keys(logMap), ...Object.keys(apiMap)])) {
    const logEv = logMap[modelId];
    const apiEv = apiMap[modelId];
    const hasActiveLog = Boolean(logEv && logEv.resetAt > now);
    const hasValidApi = Boolean(apiEv && !(apiEv.resetAt > 0 && apiEv.resetAt <= now));
    let chosen: ResolvedModelStatus | null = null;

    if (hasActiveLog && logEv) {
      const recovered = hasValidApi && apiEv && !apiEv.exhausted && apiEv.updatedAt > logEv.hitAt && apiEv.remainPercent > 0 && !isSameQuotaCycle(apiEv.resetAt, logEv.resetAt);
      if (recovered && apiEv) {
        if (apiEv.status !== 'unused' && apiEv.remainPercent < 100) {
          chosen = { modelId, displayName: nameMap[modelId] || modelId, status: apiEv.status === 'low' ? 'low' : 'normal', remainPercent: apiEv.remainPercent, usedPercent: apiEv.usedPercent, resetAt: apiEv.resetAt, source: 'api', sharedModels: apiEv.sharedModels };
        }
      } else {
        chosen = { modelId, displayName: nameMap[modelId] || modelId, status: 'exhausted', remainPercent: 0, usedPercent: 100, resetAt: logEv.resetAt, hitAt: logEv.hitAt, source: 'log', sharedModels: apiEv?.sharedModels };
      }
    } else if (hasValidApi && apiEv) {
      if (apiEv.exhausted || apiEv.remainPercent <= 0) {
        if (apiEv.resetAt > now || apiEv.resetAt === 0) {
          chosen = { modelId, displayName: nameMap[modelId] || modelId, status: 'exhausted', remainPercent: 0, usedPercent: 100, resetAt: apiEv.resetAt, source: 'api', sharedModels: apiEv.sharedModels };
        }
      } else if (apiEv.status !== 'unused' && apiEv.remainPercent < 100) {
        chosen = { modelId, displayName: nameMap[modelId] || modelId, status: apiEv.remainPercent <= FREE_QUOTA_LOW_PERCENT ? 'low' : 'normal', remainPercent: apiEv.remainPercent, usedPercent: apiEv.usedPercent, resetAt: apiEv.resetAt, source: 'api', sharedModels: apiEv.sharedModels };
      }
    }
    if (chosen) merged.set(modelId, chosen);
  }

  const sorted = Array.from(merged.values()).sort((a, b) =>
    statusPriority(a.status) - statusPriority(b.status) || a.remainPercent - b.remainPercent || (a.resetAt || Number.MAX_SAFE_INTEGER) - (b.resetAt || Number.MAX_SAFE_INTEGER)
  );
  const result: ResolvedModelStatus[] = [];
  const coveredLower = new Set<string>();
  const seenDisplayKey = new Set<string>();
  for (const item of sorted) {
    const lowerId = item.modelId.toLowerCase();
    if (coveredLower.has(lowerId) || (item.sharedModels || []).some((m) => coveredLower.has(m.toLowerCase()))) continue;
    const dispKey = `${item.displayName.toLowerCase()}|${item.status}|${item.remainPercent}|${Math.floor((item.resetAt || 0) / 60000)}`;
    if (seenDisplayKey.has(dispKey)) continue;
    result.push(item);
    seenDisplayKey.add(dispKey);
    coveredLower.add(lowerId);
    for (const sm of item.sharedModels || []) coveredLower.add(sm.toLowerCase());
  }
  return result;
}

export function resolveAccountTrackedFreeModels(
  file: CooldownEventFile | null | undefined, uid: string, now: number = Date.now(), enterpriseId?: string
): TrackedFreeModel[] {
  if (!file || !uid) return [];
  const nameMap = file.modelNames || {};
  const entries = Object.values((file.quotaByUid && file.quotaByUid[modelQuotaAccountKey(uid, enterpriseId)]) || {}).filter((s) => Boolean(s?.modelId));
  if (entries.length === 0) return [];

  const rank = (s: ModelQuotaSnapshot): number =>
    (s.exhausted || s.status === 'exhausted') ? 0 : s.status === 'low' ? 1 : (s.status === 'normal' && s.remainPercent < 100 && !(s.resetAt > 0 && s.resetAt <= now)) ? 2 : 3;
  const sorted = [...entries].sort((a, b) => rank(a) - rank(b) || a.remainPercent - b.remainPercent || (nameMap[a.modelId] || a.modelId).localeCompare(nameMap[b.modelId] || b.modelId));

  const out: TrackedFreeModel[] = [];
  const coveredLower = new Set<string>();
  const seenNames = new Set<string>();
  for (const snap of sorted) {
    const lowerId = snap.modelId.toLowerCase();
    if (coveredLower.has(lowerId) || (snap.sharedModels || []).some((m) => coveredLower.has(m.toLowerCase()))) continue;
    const expired = snap.resetAt > 0 && snap.resetAt <= now;
    const status: TrackedFreeModel['status'] = expired ? 'unused' : (snap.exhausted || snap.remainPercent <= 0) ? 'exhausted' : (snap.status === 'unused' || snap.remainPercent >= 100) ? 'unused' : (snap.remainPercent <= FREE_QUOTA_LOW_PERCENT ? 'low' : 'normal');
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

export const resolveAccountModelQuotaMeta = (
  file: CooldownEventFile | null | undefined, uid: string, enterpriseId?: string
): ModelQuotaMeta | null => (file?.quotaMetaByUid && uid ? file.quotaMetaByUid[modelQuotaAccountKey(uid, enterpriseId)] || null : null);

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
    if (!forceRefresh && this.cachedCatalog && now - this.cachedCatalog.at < this.catalogTtlMs) return this.cachedCatalog.data;
    let extraModelNames: Record<string, string> | undefined;
    try { extraModelNames = loadCooldownEvents().modelNames; } catch { /* ignore */ }
    const data = discoverModelCatalog({ appRoot: this.appRoot, productCacheDir: this.productCacheDir, productJsonPaths: this.productJsonPaths, extraModelNames });
    this.cachedCatalog = { at: now, data };
    return data;
  }

  private resolveEndpointBase(domain?: string): string {
    return this.baseUrl || getCodeBuddyBaseUrl(domain).replace(/\/+$/, '');
  }

  private async fetchSingleBatch(
    url: string, headers: Record<string, string>, batch: string[], now: number
  ): Promise<{ items: ModelQuotaSnapshot[]; unauthorized?: boolean; unsupported?: boolean; error?: string }> {
    let res: HttpCompatResponse<any>;
    try { res = await httpRequest<any>(url, { method: 'POST', headers, body: { models: batch }, timeout: 6000, retries: 1 }); }
    catch (err: any) { return { items: [], error: err?.message || String(err) }; }
    if (isUnauthorizedResponse(res)) return { items: [], unauthorized: true, error: res.data?.msg || `HTTP ${res.status}` };
    if (isUnsupportedRouteResponse(res)) return { items: [], unsupported: true, error: `HTTP ${res.status}` };
    if (res.status !== 200) return { items: [], error: res.data?.msg || `HTTP ${res.status}` };
    try { return { items: parseModelQuotaResponse(batch, res.data, now) }; }
    catch (err: any) { return { items: [], error: err?.message || String(err) }; }
  }

  private async fetchBatches(
    account: CodeBuddyAccount, modelIds: string[]
  ): Promise<{ items: ModelQuotaSnapshot[]; unauthorized?: boolean; unsupported?: boolean; error?: string }> {
    const base = this.resolveEndpointBase(account.domain);
    const url = base + API_ENDPOINTS.CHAT_RATE_LIMIT_PROGRESS;
    const headers = buildAuthHeaders(account, base, { 'Content-Type': 'application/json' });
    const batches: string[][] = [];
    for (let i = 0; i < modelIds.length; i += FREE_QUOTA_BATCH_SIZE) batches.push(modelIds.slice(i, i + FREE_QUOTA_BATCH_SIZE));
    if (batches.length === 0) return { items: [] };

    const now = Date.now();
    // 先探测第一批识别 401/404，剩余批次并发拉取
    const first = await this.fetchSingleBatch(url, headers, batches[0], now);
    if (first.unauthorized || first.unsupported || first.error || batches.length === 1) return first;

    const rest = await Promise.all(batches.slice(1).map((b) => this.fetchSingleBatch(url, headers, b, now)));
    const collected = [...first.items];
    for (const r of rest) {
      if (r.unauthorized || r.unsupported || r.error) return r;
      collected.push(...r.items);
    }
    return { items: collected };
  }

  private applyWritesToFile(file: CooldownEventFile, writes: PendingQuotaWrite[], modelNames: Record<string, string>): void {
    file.modelNames = sanitizeModelNames({ ...sanitizeModelNames(file.modelNames), ...sanitizeModelNames(modelNames) });
    file.quotaByUid = file.quotaByUid || {};
    file.quotaMetaByUid = file.quotaMetaByUid || {};
    for (const { scopeKey, items, meta } of writes) {
      file.quotaMetaByUid[scopeKey] = meta;
      if (items !== null) {
        const nextMap: Record<string, ModelQuotaSnapshot> = {};
        for (const snap of items) {
          nextMap[snap.modelId] = snap;
          const existingLog = file.byUid[scopeKey]?.[snap.modelId];
          if (existingLog && !snap.exhausted && snap.remainPercent > 0 && snap.updatedAt > existingLog.hitAt && !isSameQuotaCycle(snap.resetAt, existingLog.resetAt)) {
            delete file.byUid[scopeKey][snap.modelId];
            if (Object.keys(file.byUid[scopeKey]).length === 0) delete file.byUid[scopeKey];
          }
        }
        if (Object.keys(nextMap).length > 0) file.quotaByUid[scopeKey] = nextMap;
        else delete file.quotaByUid[scopeKey];
      }
    }
  }

  private persistQuotaWrites(writes: PendingQuotaWrite[], modelNames: Record<string, string>): void {
    if (writes.length === 0) return;
    withFileLockSync(PATHS.COOLDOWN_EVENTS_FILE, () => {
      const file = loadCooldownEvents();
      this.applyWritesToFile(file, writes, modelNames);
      pruneAndSaveCooldownEvents(file);
    });
    this.emit('change', { scopeKey: writes[writes.length - 1].scopeKey, count: writes.length });
  }

  public async syncAccount(
    account: CodeBuddyAccount, store?: AccountStore, options: { force?: boolean; deferWrites?: PendingQuotaWrite[] } = {}
  ): Promise<AccountModelQuotaSyncResult> {
    const uid = String(account?.uid || '').trim();
    if (!uid || !account.accessToken || account.status === 'disabled') return { ok: false, uid, items: [], skipped: true };
    const scopeKey = modelQuotaAccountKey(uid, extractEnterpriseInfo(account).enterpriseId || '');

    if (!options.force && this.dedupMs > 0) {
      const cached = this.lastSyncedByUid.get(scopeKey);
      if (cached && Date.now() - cached.at < this.dedupMs) return cached.res;
    }
    const inflight = this.inFlightByUid.get(scopeKey);
    if (inflight) return inflight;

    const task = this.executeSyncAccount(account, scopeKey, store, options.deferWrites).finally(() => {
      if (this.inFlightByUid.get(scopeKey) === task) this.inFlightByUid.delete(scopeKey);
    });
    this.inFlightByUid.set(scopeKey, task);
    const res = await task;
    if (res.ok || res.unsupported) this.lastSyncedByUid.set(scopeKey, { at: Date.now(), res });
    return res;
  }

  private async executeSyncAccount(
    account: CodeBuddyAccount, scopeKey: string, store?: AccountStore, deferWrites?: PendingQuotaWrite[]
  ): Promise<AccountModelQuotaSyncResult> {
    const uid = account.uid;
    let working = account;
    let refreshedInCycle = false;

    if (working.expiresAt && working.expiresAt <= Date.now() + 60_000 && working.refreshToken && this.checkinService) {
      const refreshed = await this.checkinService.tryRefreshAccountToken(working, store, { reason: 'pre_expiry' });
      if (refreshed) { working = refreshed; refreshedInCycle = true; }
    }

    const catalog = this.getCatalog(false);
    let outcome = await this.fetchBatches(working, catalog.modelIds);
    if (outcome.unauthorized && !refreshedInCycle && working.refreshToken && this.checkinService) {
      const refreshed = await this.checkinService.tryRefreshAccountToken(working, store, { reason: 'unauthorized' });
      if (refreshed) { working = refreshed; outcome = await this.fetchBatches(working, catalog.modelIds); }
    }

    const enqueueOrPersist = (write: PendingQuotaWrite, throwOnErr: boolean): string | null => {
      if (deferWrites) { deferWrites.push(write); return null; }
      try { this.persistQuotaWrites([write], catalog.modelNames); return null; }
      catch (err: any) { return throwOnErr ? (err?.message || String(err)) : null; }
    };

    if (outcome.unsupported) {
      enqueueOrPersist({ scopeKey, items: null, meta: { updatedAt: Date.now(), source: 'api', unsupported: true } }, false);
      return { ok: false, uid, items: [], unsupported: true, error: outcome.error };
    }
    if (outcome.error || outcome.unauthorized) {
      if (outcome.unauthorized && !working.refreshToken && store && typeof store.updateStatus === 'function') {
        await store.updateStatus(account.id, 'expired').catch(() => {});
      }
      enqueueOrPersist({ scopeKey, items: null, meta: { updatedAt: Date.now(), source: 'api', error: outcome.error || 'unauthorized' } }, false);
      return { ok: false, uid, items: [], unauthorized: outcome.unauthorized, error: outcome.error || 'unauthorized' };
    }
    const writeErr = enqueueOrPersist({ scopeKey, items: outcome.items, meta: { updatedAt: Date.now(), source: 'api' } }, true);
    return writeErr ? { ok: false, uid, items: outcome.items, error: writeErr } : { ok: true, uid, items: outcome.items };
  }

  public async syncAccounts(
    accounts: CodeBuddyAccount[], store?: AccountStore, options: { force?: boolean; delayMs?: number; concurrency?: number } = {}
  ): Promise<BatchModelQuotaSyncReport> {
    const report: BatchModelQuotaSyncReport = { total: accounts.length, synced: 0, skipped: 0, unsupported: 0, failed: 0, errors: [] };
    const delayMs = options.delayMs ?? 0;
    const concurrency = delayMs > 0 ? 1 : (options.concurrency ?? DEFAULT_SYNC_CONCURRENCY);
    const seenUids = new Set<string>();
    const eligible: CodeBuddyAccount[] = [];

    for (const acc of accounts) {
      const rtRejected = Boolean(acc.refreshToken && typeof (this.checkinService as any)?.isRefreshTokenRejected === 'function' && (this.checkinService as any).isRefreshTokenRejected(acc.refreshToken));
      if (acc.status === 'disabled' || (acc.status === 'expired' && (!acc.refreshToken || rtRejected)) || !acc.uid || !acc.accessToken) { report.skipped++; continue; }
      const key = `${acc.uid}:${extractEnterpriseInfo(acc).enterpriseId || 'personal'}`;
      if (seenUids.has(key)) { report.skipped++; continue; }
      seenUids.add(key);
      eligible.push(acc);
    }

    const pendingWrites: PendingQuotaWrite[] = [];
    const catalog = this.getCatalog(false);
    const runAll = async () => {
      const results = await mapWithConcurrency(eligible, concurrency, async (acc) => {
        const res = await this.syncAccount(acc, store, { force: options.force, deferWrites: pendingWrites });
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        return { acc, res };
      });
      if (pendingWrites.length > 0) {
        try { this.persistQuotaWrites(pendingWrites, catalog.modelNames); }
        catch (err: any) { report.errors.push(`persist: ${err?.message || String(err)}`); }
      }
      for (const { acc, res } of results) {
        if (res.skipped) report.skipped++;
        else if (res.ok) report.synced++;
        else if (res.unsupported) report.unsupported++;
        else { report.failed++; report.errors.push(`${acc.displayName || acc.nickname || acc.email || acc.id}: ${res.error || 'unknown'}`); }
      }
    };

    if (store && typeof store.batch === 'function') await store.batch(runAll);
    else await runAll();
    return report;
  }
}
