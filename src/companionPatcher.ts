import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { atomicWriteFileSync } from './atomicFile';

export const COMPANION_HOTSWAP_MARKER = '/*__BYOK_HOTSWAP_V4__*/';
const hasAnyCompanionMarker = (src: string): boolean => src.includes('/*__BYOK_HOTSWAP_V');
const normDomExpr = (expr: string): string =>
  `((_d=>{const _s=String(_d||"").trim().toLowerCase().replace(/^https?:\\/\\//,"").replace(/\\/.*$/,"");return!_s||_s==="www.codebuddy.cn"||_s==="codebuddy.cn"||_s==="copilot.tencent.com"?"__cn__":_s})(${expr}))`;

export type CompanionTargetId = 'native_chat_worker' | 'external_product_binding' | 'codebuddy_auth';
export type CompanionStatus = 'patched' | 'already_patched' | 'skipped_missing' | 'skipped_drifted' | 'needs_elevation' | 'syntax_failed' | 'write_failed';

export interface CompanionCopyItem {
  id: CompanionTargetId;
  targetPath: string;
  originPath?: string;
  stagedPath: string;
  stagedOriginPath?: string;
}

export interface CompanionTargetReport {
  id: CompanionTargetId;
  filePath?: string;
  status: CompanionStatus;
  repatched?: boolean;
  detail?: string;
  copyItem?: CompanionCopyItem;
}

export interface CompanionHealSummary {
  detectedCount: number;
  activeCount: number;
  repatchedCount: number;
  needsElevationItems: CompanionCopyItem[];
  reports: CompanionTargetReport[];
}

export type SyntaxValidatorFn = (src: string, filePath: string) => { valid: boolean; error?: string; reason?: string };

const isPermissionError = (err: any): boolean =>
  ['EACCES', 'EPERM', 'EROFS', 'EBUSY'].includes(String(err?.code || '')) ||
  /operation not permitted|permission denied|拒绝访问|另一个程序正在使用/i.test(String(err?.message || ''));

const HEALTHY_COMPANION_STAT_CACHE = new Map<string, string>();
const HEALTHY_COMPANION_CACHE_MAX = 32;

function getStatSig(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return '';
  }
}

function cacheHealthyCompanion(filePath: string, sig?: string): void {
  const s = sig || getStatSig(filePath);
  if (!s) return;
  if (HEALTHY_COMPANION_STAT_CACHE.size >= HEALTHY_COMPANION_CACHE_MAX) HEALTHY_COMPANION_STAT_CACHE.clear();
  HEALTHY_COMPANION_STAT_CACHE.set(filePath, s);
}

/**
 * 基于 main.js 路径自动推导 CodeBuddy 5.x / WorkBuddy 5.x 配套运行时文件路径。
 * 兼容：
 *  - CodeBuddy CN / Intl: <appRoot>/out/vs/code/node/codebuddyNativeChatWorker/index.js
 *                         <appRoot>/extensions/genie/harness/node_modules/@tencent-ai/agent-harness/lib/runtime/{external-product-binding,codebuddy-auth}.js
 *  - WorkBuddy (asar):    <resources>/app.asar.unpacked/node_modules/@genie/agent-harness/lib/runtime/{external-product-binding,codebuddy-auth}.js
 */
export function resolveCompanionPaths(mainJsPath: string): Record<CompanionTargetId, string | null> {
  const outDir = path.dirname(mainJsPath);
  const appRoot = path.dirname(outDir);
  const resourcesDir = path.dirname(appRoot);

  const pickFirst = (candidates: string[]): string | null => {
    for (const c of candidates) {
      try { if (fs.existsSync(c) && fs.statSync(c).isFile()) return c; } catch { /* ignore */ }
    }
    return null;
  };

  const harnessRoots = [
    path.join(appRoot, 'extensions', 'genie', 'harness', 'node_modules', '@tencent-ai', 'agent-harness', 'lib', 'runtime'),
    path.join(appRoot, 'node_modules', '@genie', 'agent-harness', 'lib', 'runtime'),
    path.join(resourcesDir, 'app.asar.unpacked', 'node_modules', '@genie', 'agent-harness', 'lib', 'runtime'),
    path.join(resourcesDir, 'app.asar.unpacked', 'node_modules', '@tencent-ai', 'agent-harness', 'lib', 'runtime')
  ];

  return {
    native_chat_worker: pickFirst([
      path.join(outDir, 'vs', 'code', 'node', 'codebuddyNativeChatWorker', 'index.js')
    ]),
    external_product_binding: pickFirst(harnessRoots.map((r) => path.join(r, 'external-product-binding.js'))),
    codebuddy_auth: pickFirst(harnessRoots.map((r) => path.join(r, 'codebuddy-auth.js')))
  };
}

/**
 * 1) external-product-binding.js
 * 目的：同域同租户（个人号切个人号）时，sameBinding 返回 true，避免 codebuddy-product.js 将 productReady 置 false 锁死会话。
 * 跨租户（organizationId 变化）、跨域名（credentialDomain 变化）、登出（任一 accountId 为空）均保持原厂严格隔离。
 */
export function transformExternalProductBinding(src: string): { ok: true; patched: string } | { ok: false; reason: string } {
  const re = /(export function sameBinding\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{return \2!==void 0&&)\2\.accountId===\3\.accountId(&&\2\.authMethodId===\3\.authMethodId&&)\2\.credentialDomain===\3\.credentialDomain(&&\2\.organizationId===\3\.organizationId&&\2\.idp===\3\.idp\})/;
  const m = src.match(re);
  if (!m) return { ok: false, reason: 'sameBinding anchor drifted' };
  const patched = `${COMPANION_HOTSWAP_MARKER}\n` + src.replace(re, (_, pre, a, b, mid, post) =>
    `${pre}Boolean(${a}.accountId)&&Boolean(${b}.accountId)${mid}${normDomExpr(`${a}.credentialDomain`)}===${normDomExpr(`${b}.credentialDomain`)}${post}`
  );
  return { ok: true, patched };
}

/**
 * 2) codebuddy-auth.js
 * 目的：commitExternalAccount 与 sameOwnerContext 在「同域同租户同方式、双方均为已登录账号」热切时令 fenceExisting=false，
 * 走官方原生 child.setAuthentication(r) 原地热更新私有会话子进程里的 uid + accessToken，不杀子进程、不重放 .jsonl。
 * CN 域别名（空 / www.codebuddy.cn / copilot.tencent.com）归一为同一国内域，消除冷启动原生登录态首次切号的误判。
 * 登出、跨企业租户、CN↔Intl 跨域均严格保持 fenceExisting=true。
 */
export function transformCodebuddyAuth(src: string): { ok: true; patched: string } | { ok: false; reason: string } {
  // 2a. sameOwnerContext: 兼容带 domain 对比的完整体与最小骨架
  const ownerWithDomRe = /(function ([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{return )\3\?\.id===\6\.id(&&\(\3\.authMethodId\?\?null\)===\(\6\.authMethodId\?\?null\)&&\(\3\.organization\?\.id\?\?null\)===\(\6\.organization\?\.id\?\?null\)[\s\S]{0,160}?)\(\5\.domain\?\?null\)===\(\8\.domain\?\?null\)(\})/;
  const ownerFallbackRe = /(function ([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{return )\3\?\.id===\6\.id(&&\(\3\.authMethodId\?\?null\)===\(\6\.authMethodId\?\?null\)&&\(\3\.organization\?\.id\?\?null\)===\(\6\.organization\?\.id\?\?null\))/;
  const omFull = src.match(ownerWithDomRe);
  const om = omFull || src.match(ownerFallbackRe);
  if (!om) return { ok: false, reason: 'sameOwnerContext anchor drifted' };
  const ownerFn = om[2];

  // 2b. commitExternalAccount: remove redundant `this.state.snapshot.account.id!==t.account.id||` right before `!ownerFn(...)`
  const commitRe = new RegExp(
    `(this\\.state\\.snapshot\\.state!=="authenticated"\\|\\|)this\\.state\\.snapshot\\.account\\.id!==([A-Za-z_$][\\w$]*)\\.account\\.id\\|\\|(!${ownerFn}\\(this\\.state\\.snapshot\\.account,this\\.state\\.providerIdentity,this\\.state\\.credential,\\2\\.account,\\2\\.account\\.providerIdentity,\\2\\.credential\\))`
  );
  if (!commitRe.test(src)) return { ok: false, reason: 'commitExternalAccount fence anchor drifted' };

  let out = omFull
    ? src.replace(ownerWithDomRe, (_, pre, _fn, s, _t, e, i, _n, a, mid, post) =>
        `${pre}Boolean(${s}?.id)&&Boolean(${i}?.id)${mid}${normDomExpr(`${e}?.domain`)}===${normDomExpr(`${a}?.domain`)}${post}`
      )
    : src.replace(ownerFallbackRe, (_, pre, _fn, s, _t, _e, i, _n, _a, post) =>
        `${pre}Boolean(${s}?.id)&&Boolean(${i}?.id)${post}`
      );
  out = out.replace(commitRe, '$1$3');
  return { ok: true, patched: `${COMPANION_HOTSWAP_MARKER}\n${out}` };
}

/**
 * 3) codebuddyNativeChatWorker/index.js
 * 七处零硬编码混淆名的语义补丁：
 *  3a. 凭证指纹 CHn/$oa 加入 accessToken（确保同号刷 Token 与换号均必发 account/provision），
 *      AHn/Moa 仅归一 CN 域别名并保持 e.id===t.id（对原生二进制 agent-harness.exe，换 uid 必须如实走
 *      productGate + productProvisioner.reprovision()，避免 harness 内 productReady=false 永久死锁 -32002）；
 *  3b. 共享 Harness 分组 _ut / Paa 按登录态 + enterpriseId + endpoint 归组，不因个人号 uid 切换触发 leaveShared；
 *  3c. MCP Client Stack 缓存键 Uc() 按 enterpriseId 归组（切换个人号不再销毁重连全部 MCP）；
 *  3d. Webview 账号变更通知观察器 gFi 按「登录态 + enterpriseId + 归一化域名」去重，避免同域切个人号触发
 *      ChatViewService.notifyAccountChange -> resetAppStore() -> clearPersistedSessionGroups() 导致右侧会话 Tab 清空白屏；
 *  3e. ProductProvisioner 账号归属键 eB/ZM 对个人号归一为 "__personal__"，切个人号后 0ms 跳过远程 resync 等待，
 *      35ms 内直接提交 product/provision 令 agent-harness.exe 瞬间恢复 productReady=true 并打开 productGate；
 *  3f. MemoryService (Gn/LRr) identity 按「登录态 + enterpriseId + 归一化域名」计算，根治切号或轮次准备期
 *      抛出 MEMORY_IDENTITY_CHANGED -> 错误码 3012（AI 运行环境未能接收这条消息）；
 *  3g. ComputerUse accountChanged 按同域同租户归组，避免个人号热切误撤销授权与挂载项。
 */
export function transformNativeChatWorker(src: string): { ok: true; patched: string; applied: string[] } | { ok: false; reason: string } {
  let out = src;
  const applied: string[] = [];

  // 3a. CHn/$oa + AHn/Moa (global match: 5.1.0 内含两处 AccountProvisioner)
  const provisionRe = /(function ([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)\)\{return JSON\.stringify\(([A-Za-z_$][\w$]*)\(\3\)\?\?\{state:"unauthenticated"\}\)\})(function ([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{return!!\7&&!!\8&&\7\.id===\8\.id&&\7\.authMethodId===\8\.authMethodId&&\7\.organizationId===\8\.organizationId&&)\7\.credentialDomain===\8\.credentialDomain(\})/g;
  if (!provisionRe.test(out)) return { ok: false, reason: 'accountProvisioner CHn/AHn anchor drifted' };
  provisionRe.lastIndex = 0;
  out = out.replace(provisionRe, (_, _chnFull, chnName, chnArg, vgrName, ahnPre, _ahnName, a1, a2, ahnEnd) => {
    const newChn = `function ${chnName}(${chnArg}){const _b=${vgrName}(${chnArg});return JSON.stringify(_b?{..._b,_t:String(${chnArg}?.credential?.accessToken||"")}:{state:"unauthenticated"})}`;
    return `${newChn}${ahnPre}${normDomExpr(`${a1}.credentialDomain`)}===${normDomExpr(`${a2}.credentialDomain`)}${ahnEnd}`;
  });
  applied.push('provision_token_sync');

  // 3b. Shared harness grouping (_ut + Paa) — optional sub-anchor
  const groupRe = /(account:\{uid:)([A-Za-z_$][\w$]*)\?\.uid\?\?"",(enterpriseId:\2\?\.enterpriseId\?\?"",endpoint:[A-Za-z_$][\w$]*\?\.accountEndpoint\?\?""\},product:[\s\S]{0,180}?function [A-Za-z_$][\w$]*\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{return )\4\.uid===\5\.uid(&&\4\.enterpriseId===\5\.enterpriseId&&\4\.endpoint===\5\.endpoint\})/;
  if (groupRe.test(out)) {
    out = out.replace(groupRe, (_, pre, rVar, mid, eVar, tVar, post) =>
      `${pre}(${rVar}?.uid?"__byok_shared__":""),${mid}Boolean(${eVar}.uid)===Boolean(${tVar}.uid)${post}`
    );
    applied.push('shared_harness_group');
  }

  // 3c. MCP Client Stack Uc() cache key — optional sub-anchor
  const mcpRe = /(const ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(\),([A-Za-z_$][\w$]*)=`\$\{([A-Za-z_$][\w$]*)\}(?:\r?\n|\\n))\$\{\2\.storePath\}((?:\r?\n|\\n)\$\{\2\.mcpSchemaUrl\}`;if\(([A-Za-z_$][\w$]*)&&([A-Za-z_$][\w$]*)===\4\)return \7;)/;
  const entVarMatch = out.match(/currentEnterpriseId:\(\)=>([A-Za-z_$][\w$]*)\?\.account\.enterpriseId/);
  if (mcpRe.test(out) && entVarMatch) {
    const rrVar = entVarMatch[1];
    out = out.replace(mcpRe, `$1\${${rrVar}?.account?.enterpriseId||"__personal__"}$6`);
    applied.push('mcp_keepalive');
  }

  // 3d. Webview ChatViewService.notifyAccountChange 去重守卫 — optional sub-anchor（同域同租户切号保活打开的会话 Tab，防白屏）
  const notifyAccRe = /\b([A-Za-z_$][\w$]*)=new ([A-Za-z_$][\w$]*)\(\(\)=>([A-Za-z_$][\w$]*)\("ChatViewService","notifyAccountChange",\[\],!0\)\)/;
  if (notifyAccRe.test(out)) {
    out = out.replace(notifyAccRe, (_, varName, _clsName, rpcFn) =>
      `${varName}={lastKey:void 0,observe(e){const _k=e?.account?.uid?\`\${e?.account?.enterpriseId??""}\\n\${${normDomExpr('e?.auth?.domain??e?.domain')}}\`:"";_k!==this.lastKey&&(this.lastKey=_k,${rpcFn}("ChatViewService","notifyAccountChange",[],!0))}}`
    );
    applied.push('keep_tabs_on_inplace');
  }

  // 3e. ProductProvisioner eB/ZM 个人号归属归一 — optional sub-anchor（global: 两处副本，35ms 秒级恢复 agent-harness.exe productReady）
  const prodAccKeyRe = /(function ([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)\)\{return \3\.state!=="authenticated"\?"":`\$\{)\3\.account\.id(\}\\0\$\{\3\.account\.organization\?\.id\?\?""\}`\})(?=function [A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*,[A-Za-z_$][\w$]*,[A-Za-z_$][\w$]*\)\{if\([A-Za-z_$][\w$]*\.state!=="authenticated"\)return\{action:"wait",reason:"account_changed"\})/g;
  if (prodAccKeyRe.test(out)) {
    prodAccKeyRe.lastIndex = 0;
    out = out.replace(prodAccKeyRe, (_, pre, _fn, arg, post) =>
      `${pre}${arg}.account.organization?.id?${arg}.account.id:"__personal__"${post}`
    );
    applied.push('product_reprovision_fast');
  }

  // 3f. MemoryService (Gn/LRr) identity 同域同租户稳定化 — optional sub-anchor（根治 MEMORY_IDENTITY_CHANGED -> 错误码 3012）
  const memIdRe = /(sharedDataPath:\(\)=>[A-Za-z_$][\w$]*\(\),identity:\(\)=>)(JSON\.stringify\(([A-Za-z_$][\w$]*)\?\.account\?\?\{state:"unauthenticated"\}\))/;
  if (memIdRe.test(out)) {
    out = out.replace(memIdRe, (_, pre, _orig, rrVar) =>
      `${pre}(${rrVar}?.account?.uid?JSON.stringify({scope:"auth",enterpriseId:${rrVar}.account.enterpriseId??"",domain:${normDomExpr(`${rrVar}.auth?.domain??${rrVar}.domain`)}}):'{"state":"unauthenticated"}')`
    );
    applied.push('memory_identity_scope');
  }

  // 3g. ComputerUse accountChanged 同域同租户去重 — optional sub-anchor（避免个人号热切误撤销授权）
  const cuRe = /(\.currentSessionSubject\.subscribe\(([A-Za-z_$][\w$]*)=>([A-Za-z_$][\w$]*)\.accountChanged\()\2\?\.account\.uid(\)\),\3\.accountChanged\()([A-Za-z_$][\w$]*)\?\.account\.uid(\))/;
  if (cuRe.test(out)) {
    const scopeExpr = (v: string) => `(${v}?.account?.uid?\`\${${v}.account.enterpriseId??""}\\0\${${normDomExpr(`${v}.auth?.domain??${v}.domain`)}}\`:void 0)`;
    out = out.replace(cuRe, (_, pre, tVar, _eVar, mid, rrVar, post) =>
      `${pre}${scopeExpr(tVar)}${mid}${scopeExpr(rrVar)}${post}`
    );
    applied.push('computer_use_scope');
  }

  // 3h. RemoteDiscoveryProvider WSL/SSH authority 大小写无关比对 — optional sub-anchor（根治 WSL 发行版名含大写字母如 wsl+Ubuntu 经 new URL() 小写化后报 unverified-workspace-source）
  const remoteAuthRe = /(([A-Za-z_$][\w$]*)\.protocol==="vscode-remote:"&&)([A-Za-z_$][\w$]*\(\2\.host\))===(this\.options\.authority)/;
  if (remoteAuthRe.test(out)) {
    out = out.replace(remoteAuthRe, '$1String($3||"").toLowerCase()===String($4||"").toLowerCase()');
    applied.push('remote_discovery_authority_ci');
  }

  return { ok: true, patched: `${COMPANION_HOTSWAP_MARKER}\n${out}`, applied };
}

function transformByTarget(id: CompanionTargetId, cleanSrc: string): { ok: true; patched: string; detail?: string } | { ok: false; reason: string } {
  if (id === 'external_product_binding') return transformExternalProductBinding(cleanSrc);
  if (id === 'codebuddy_auth') return transformCodebuddyAuth(cleanSrc);
  const res = transformNativeChatWorker(cleanSrc);
  return res.ok ? { ok: true, patched: res.patched, detail: res.applied.join('+') } : res;
}

function loadCleanCompanion(filePath: string, originPath: string): { src: string; originToWrite: string | null } | null {
  let current: string;
  try { current = fs.readFileSync(filePath, 'utf8'); } catch { return null; }
  if (!hasAnyCompanionMarker(current)) {
    return { src: current, originToWrite: current };
  }
  if (fs.existsSync(originPath)) {
    try {
      const origin = fs.readFileSync(originPath, 'utf8');
      if (!hasAnyCompanionMarker(origin)) return { src: origin, originToWrite: null };
    } catch { /* ignore */ }
  }
  return null;
}

/**
 * 检查并自愈 5.x 配套热切补丁（全量优雅降级：任何目标缺失或锚点漂移绝不阻断 main.js 切号链路）。
 */
export function healCompanionPatches(
  mainJsPath: string,
  validateSyntax: SyntaxValidatorFn,
  stageRoot?: string
): CompanionHealSummary {
  const paths = resolveCompanionPaths(mainJsPath);
  const summary: CompanionHealSummary = { detectedCount: 0, activeCount: 0, repatchedCount: 0, needsElevationItems: [], reports: [] };
  const ids: CompanionTargetId[] = ['native_chat_worker', 'external_product_binding', 'codebuddy_auth'];

  for (const id of ids) {
    const filePath = paths[id];
    if (!filePath) {
      summary.reports.push({ id, status: 'skipped_missing' });
      continue;
    }
    summary.detectedCount++;
    const originPath = `${filePath}.byok-origin`;

    const currentSig = getStatSig(filePath);
    if (currentSig && HEALTHY_COMPANION_STAT_CACHE.get(filePath) === currentSig) {
      summary.activeCount++;
      summary.reports.push({ id, filePath, status: 'already_patched', repatched: false });
      continue;
    }

    try {
      const current = fs.readFileSync(filePath, 'utf8');
      if (current.includes(COMPANION_HOTSWAP_MARKER)) {
        const chk = validateSyntax(current, filePath);
        if (chk.valid || chk.reason === 'no_runtime') {
          if (chk.valid && currentSig) cacheHealthyCompanion(filePath, currentSig);
          summary.activeCount++;
          summary.reports.push({ id, filePath, status: 'already_patched', repatched: false });
          continue;
        }
      }
    } catch { /* fall through */ }

    const loaded = loadCleanCompanion(filePath, originPath);
    if (!loaded) {
      summary.reports.push({ id, filePath, status: 'skipped_drifted', detail: 'clean origin unavailable' });
      continue;
    }

    const tr = transformByTarget(id, loaded.src);
    if (!tr.ok) {
      summary.reports.push({ id, filePath, status: 'skipped_drifted', detail: tr.reason });
      continue;
    }

    const chk = validateSyntax(tr.patched, filePath);
    if (!chk.valid && chk.reason !== 'no_runtime') {
      summary.reports.push({ id, filePath, status: 'syntax_failed', detail: chk.error });
      continue;
    }

    let wroteOrigin = false;
    try {
      if (loaded.originToWrite !== null) {
        const existed = fs.existsSync(originPath);
        atomicWriteFileSync(originPath, loaded.originToWrite);
        wroteOrigin = !existed;
      }
      atomicWriteFileSync(filePath, tr.patched);
      cacheHealthyCompanion(filePath);
      summary.activeCount++;
      summary.repatchedCount++;
      summary.reports.push({ id, filePath, status: 'patched', repatched: true, detail: tr.detail });
    } catch (err: any) {
      if (wroteOrigin) { try { fs.unlinkSync(originPath); } catch { /* ignore */ } }
      if (isPermissionError(err) && stageRoot) {
        try {
          fs.mkdirSync(stageRoot, { recursive: true });
          const stagedPath = path.join(stageRoot, `${id}.patched.js`);
          atomicWriteFileSync(stagedPath, tr.patched);
          let stagedOriginPath: string | undefined;
          if (loaded.originToWrite !== null) {
            stagedOriginPath = path.join(stageRoot, `${id}.byok-origin`);
            atomicWriteFileSync(stagedOriginPath, loaded.originToWrite);
          }
          const copyItem: CompanionCopyItem = { id, targetPath: filePath, originPath: stagedOriginPath ? originPath : undefined, stagedPath, stagedOriginPath };
          summary.needsElevationItems.push(copyItem);
          summary.reports.push({ id, filePath, status: 'needs_elevation', copyItem, detail: err.message });
          continue;
        } catch { /* fall through to write_failed */ }
      }
      summary.reports.push({ id, filePath, status: 'write_failed', detail: err?.message || String(err) });
    }
  }
  return summary;
}

/** 还原全部配套热切文件至干净原版 */
export function restoreCompanionPatches(mainJsPath: string): { restored: number; errors: string[] } {
  const paths = resolveCompanionPaths(mainJsPath);
  let restored = 0;
  const errors: string[] = [];
  for (const id of ['native_chat_worker', 'external_product_binding', 'codebuddy_auth'] as CompanionTargetId[]) {
    const filePath = paths[id];
    if (!filePath) continue;
    const originPath = `${filePath}.byok-origin`;
    try {
      const cur = fs.readFileSync(filePath, 'utf8');
      if (!hasAnyCompanionMarker(cur)) continue;
      if (!fs.existsSync(originPath)) { errors.push(`${id}: missing .byok-origin`); continue; }
      const origin = fs.readFileSync(originPath, 'utf8');
      if (hasAnyCompanionMarker(origin)) { errors.push(`${id}: .byok-origin is polluted`); continue; }
      atomicWriteFileSync(filePath, origin);
      HEALTHY_COMPANION_STAT_CACHE.delete(filePath);
      restored++;
    } catch (err: any) {
      errors.push(`${id}: ${err?.message || String(err)}`);
    }
  }
  return { restored, errors };
}

/** 只读巡检配套热切补丁状态（供 runDoctor 展示） */
export function checkCompanionPatches(mainJsPath: string): { detected: number; active: number; details: string[] } {
  const paths = resolveCompanionPaths(mainJsPath);
  let detected = 0;
  let active = 0;
  const details: string[] = [];
  for (const id of ['native_chat_worker', 'external_product_binding', 'codebuddy_auth'] as CompanionTargetId[]) {
    const fp = paths[id];
    if (!fp) continue;
    detected++;
    try {
      const txt = fs.readFileSync(fp, 'utf8');
      if (txt.includes(COMPANION_HOTSWAP_MARKER)) { active++; details.push(`${id}:ok`); }
      else details.push(`${id}:pending`);
    } catch { details.push(`${id}:unreadable`); }
  }
  return { detected, active, details };
}
