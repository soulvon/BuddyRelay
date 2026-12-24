import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
import * as child_process from 'child_process';
import { PATHS, PATCH_V5 } from './constants';
import { atomicWriteFileSync } from './atomicFile';
import { getHostAppName, isSupportedCodeBuddyHost } from './host';
import { t } from './i18n';
import {
  CompanionCopyItem, CompanionHealSummary, checkCompanionPatches, healCompanionPatches, restoreCompanionPatches
} from './companionPatcher';

export interface PatchCheckResult {
  mainJsFound: boolean;
  mainJsPath?: string;
  isPatched: boolean;
  hasOriginBackup: boolean;
  version?: string;
  anchorsValid: boolean;
  details?: Record<string, any>;
  message: string;
}

export interface ElevationPlan {
  mainJsPath: string;
  originPath?: string;
  stagedMainPath: string;
  stagedOriginPath?: string;
  backupCreated: boolean;
  companionCopies?: CompanionCopyItem[];
}

export interface ElevatedApplyResult {
  success: boolean;
  cancelled?: boolean;
  mainJsPath: string;
  message: string;
  detail?: string;
  error?: string;
}

export interface ElevateRunResult { code: number; cancelled?: boolean; stdout?: string; stderr?: string; }
export type ElevateRunner = (plan: ElevationPlan) => Promise<ElevateRunResult>;

export interface ElevationArtifacts {
  scriptPath: string;
  scriptContent: string;
  errLogPath: string;
  command: string;
  commandArgs: string[];
}

export interface PatchApplyResult {
  success: boolean;
  mainJsPath: string;
  backupCreated: boolean;
  repatched?: boolean;
  needsElevation?: boolean;
  elevationPlan?: ElevationPlan;
  companionSummary?: CompanionHealSummary;
  message: string;
  error?: string;
  detail?: string;
}

/** 语法校验结论：syntax=补丁本身有问题，no_runtime=本机没有可用校验运行时，timeout=校验超时 */
export interface SyntaxCheckResult {
  valid: boolean;
  error?: string;
  reason?: 'syntax' | 'no_runtime' | 'timeout';
}

export interface PatchEngineOptions {
  mainJsPath?: string;
  appRoot?: string;
  stagedPatchDir?: string;
  elevateRunner?: ElevateRunner;
}

interface SyntaxRunner { label: string; exe: string; env: NodeJS.ProcessEnv; }
interface LoadedCleanSource { src: string; originToWrite: string | null; backupCreated: boolean; originExisted: boolean; }

const escapePsSingle = (s: string) => String(s).replace(/'/g, "''");
const escapeShSingle = (s: string) => String(s).replace(/'/g, "'\\''");
const isPermissionError = (err: any): boolean =>
  ['EACCES', 'EPERM', 'EROFS', 'EBUSY'].includes(String(err?.code || '')) ||
  /operation not permitted|permission denied|拒绝访问|另一个程序正在使用/i.test(String(err?.message || ''));

function decodeOutput(buf?: Buffer): string {
  if (!buf || buf.length === 0) return '';
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8.trim();
  try { return new TextDecoder('gbk').decode(buf).trim(); } catch { return utf8.trim(); }
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

const patchFail = (mainJsPath: string, message: string, error: string, detail?: string, extra?: Partial<PatchApplyResult>): PatchApplyResult =>
  ({ success: false, mainJsPath, backupCreated: false, message, error, detail, ...extra });

const elevateFail = (mainJsPath: string, message: string, error: string, detail?: string, cancelled?: boolean): ElevatedApplyResult =>
  ({ success: false, mainJsPath, message, error, detail, ...(cancelled ? { cancelled: true } : {}) });

const RESTORE_SIG_RE = /async restoreSession\([^)]*\)\{/g;
const BOOT_ANCHOR_RE = /constructor\([^)]*\)\{(?=this\.instantiationService=)/g;
const AUTH_EPOCH_5X_RE = /(onDidChangeSession\(([A-Za-z_$][\w$]*)=>\{try\{const ([A-Za-z_$][\w$]*)=[A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*\(\2\)\);)\3!==([A-Za-z_$][\w$]*)&&\(\4=\3,([A-Za-z_$][\w$]*)\+\+,this\.currentNativeChatAuthorityEpoch=\5\);/;
const READ_PLANE_5X_RE = /(onDidChangeSession\(([A-Za-z_$][\w$]*)=>\{const ([A-Za-z_$][\w$]*)=[A-Za-z_$][\w$]*\(\2\);)\3!==([A-Za-z_$][\w$]*)&&\(\4=\3,(this\.logService\.info\("\[ReadPlane\] account changed; restarting local history workers"\),this\.conversationReadService\?\.resetLocalWorkers\(\),this\.readPlaneRouter\?\.reset\(\))\)\}\)/;
const PRINCIPAL_GUARD_5X_RE = /(assertPrincipalRequest\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{if\(\2\.accountGeneration!==this\._accountGeneration\)throw new Error\("stale_account_generation"\);if\()(\3&&\3!==\2\.userId)(\)throw this\.logService\.warn\(`\[SessionBusV2\]\[main\] catalog principal mismatch)/;
const REFRESH_SYNC_5X_RE = /(([A-Za-z_$][\w$]*)&&\(\2\.auth\.lastRefreshTime=Date\.now\(\),await this\.storeSession\(\2\),)(this\.currentSession=\2,this\._onDidChangeSession\.fire\(\2\),)/;
const RESUME_REFRESH_5X_RE = /(function [A-Za-z_$][\w$]*\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{if\(!\2\?\.auth\.refreshToken\)return!1;const ([A-Za-z_$][\w$]*)=\2\.auth\.expiresAt\|\|0;if\(\4>0&&\4-\3<=[A-Za-z_$][\w$]*\)return!0;const ([A-Za-z_$][\w$]*)=\2\.auth\.lastRefreshTime\|\|0;return )(\5>0&&\3-\5>=[A-Za-z_$][\w$]*)(\})/;
const SESSION_PRESENCE_5X_RE = /(this\.schedule\()(this\.restoreSettled\?this\.deps\.loginDelayMs\?\?[A-Za-z_$][\w$]*:this\.deps\.restoreDelayMs\?\?[A-Za-z_$][\w$]*)(\))/;
const ESM_SYNTAX_ERR_RE = /Cannot use import statement outside a module|Unexpected token 'export'|Cannot use 'import\.meta' outside a module/i;
const VALID_SYNTAX_CACHE_MAX = 16;

/** 构造跨平台系统原生单次提权复制脚本与启动参数 */
export function buildElevationArtifacts(platform: NodeJS.Platform, plan: ElevationPlan, scriptDir: string): ElevationArtifacts {
  const errLogPath = path.join(scriptDir, 'elevate-error.log');
  if (platform === 'win32') {
    const scriptPath = path.join(scriptDir, 'elevate-copy.ps1');
    const sOrigin = plan.stagedOriginPath && plan.originPath ? escapePsSingle(plan.stagedOriginPath) : '';
    const dOrigin = plan.stagedOriginPath && plan.originPath ? escapePsSingle(plan.originPath) : '';
    const sMain = escapePsSingle(plan.stagedMainPath);
    const dMain = escapePsSingle(plan.mainJsPath);
    const extraCopies: string[] = [];
    for (const item of plan.companionCopies || []) {
      if (item.stagedOriginPath && item.originPath) {
        extraCopies.push(
          `  if (Test-Path -LiteralPath '${escapePsSingle(item.originPath)}') { Set-ItemProperty -LiteralPath '${escapePsSingle(item.originPath)}' -Name IsReadOnly -Value $false -ErrorAction SilentlyContinue }`,
          `  Copy-Item -LiteralPath '${escapePsSingle(item.stagedOriginPath)}' -Destination '${escapePsSingle(item.originPath)}' -Force`
        );
      }
      extraCopies.push(
        `  if (Test-Path -LiteralPath '${escapePsSingle(item.targetPath)}') { Set-ItemProperty -LiteralPath '${escapePsSingle(item.targetPath)}' -Name IsReadOnly -Value $false -ErrorAction SilentlyContinue }`,
        `  Copy-Item -LiteralPath '${escapePsSingle(item.stagedPath)}' -Destination '${escapePsSingle(item.targetPath)}' -Force`
      );
    }
    const scriptContent = [
      "$ErrorActionPreference = 'Stop'",
      `$errFile = '${escapePsSingle(errLogPath)}'`,
      'try {',
      `  if ('${sOrigin}' -ne '' -and '${dOrigin}' -ne '') {`,
      `    if (Test-Path -LiteralPath '${dOrigin}') { Set-ItemProperty -LiteralPath '${dOrigin}' -Name IsReadOnly -Value $false -ErrorAction SilentlyContinue }`,
      `    Copy-Item -LiteralPath '${sOrigin}' -Destination '${dOrigin}' -Force`,
      '  }',
      `  if (Test-Path -LiteralPath '${dMain}') { Set-ItemProperty -LiteralPath '${dMain}' -Name IsReadOnly -Value $false -ErrorAction SilentlyContinue }`,
      `  Copy-Item -LiteralPath '${sMain}' -Destination '${dMain}' -Force`,
      ...extraCopies,
      '} catch {',
      '  try { [System.IO.File]::WriteAllText($errFile, $_.Exception.Message, [System.Text.Encoding]::UTF8) } catch {}',
      '  exit 1',
      '}',
      ''
    ].join('\r\n');
    const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const resolvedPs = fs.existsSync(psExe) ? psExe : 'powershell.exe';
    const runnerCmd =
      `$p = Start-Process -FilePath '${escapePsSingle(resolvedPs)}' ` +
      `-ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File','${escapePsSingle(scriptPath)}') ` +
      `-Verb RunAs -Wait -PassThru; if ($null -eq $p) { exit 1 }; exit $p.ExitCode`;
    return {
      scriptPath, scriptContent, errLogPath, command: resolvedPs,
      commandArgs: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', runnerCmd]
    };
  }

  const scriptPath = path.join(scriptDir, 'elevate-copy.sh');
  const lines = ['#!/bin/sh', 'set -e'];
  if (plan.stagedOriginPath && plan.originPath) lines.push(`cp -f '${escapeShSingle(plan.stagedOriginPath)}' '${escapeShSingle(plan.originPath)}'`);
  lines.push(`cp -f '${escapeShSingle(plan.stagedMainPath)}' '${escapeShSingle(plan.mainJsPath)}'`);
  for (const item of plan.companionCopies || []) {
    if (item.stagedOriginPath && item.originPath) lines.push(`cp -f '${escapeShSingle(item.stagedOriginPath)}' '${escapeShSingle(item.originPath)}'`);
    lines.push(`cp -f '${escapeShSingle(item.stagedPath)}' '${escapeShSingle(item.targetPath)}'`);
  }
  lines.push('');
  const scriptContent = lines.join('\n');
  return platform === 'darwin'
    ? { scriptPath, scriptContent, errLogPath, command: 'osascript', commandArgs: ['-e', `do shell script "/bin/sh '${escapeShSingle(scriptPath)}'" with administrator privileges`] }
    : { scriptPath, scriptContent, errLogPath, command: 'pkexec', commandArgs: ['/bin/sh', scriptPath] };
}

/** CodeBuddy main.js 补丁注入、同进程 V8 语法校验、原文件还原与按需系统提权引擎 */
export class PatchEngine {
  private readonly customMainJsPath?: string;
  private readonly appRootPath?: string;
  private readonly stagedPatchDir?: string;
  private readonly customElevateRunner?: ElevateRunner;
  private static _preferredRunner = '';
  private static _validSyntaxCache = new Set<string>();
  private static _validFileStatCache = new Map<string, string>();
  private static _healthyPatchStatCache = new Map<string, string>();

  constructor(options?: PatchEngineOptions) {
    this.customMainJsPath = options?.mainJsPath;
    this.appRootPath = options?.appRoot;
    this.stagedPatchDir = options?.stagedPatchDir;
    this.customElevateRunner = options?.elevateRunner;
  }

  public locateMainJs(): string | null {
    if (this.customMainJsPath && fs.existsSync(this.customMainJsPath)) return this.customMainJsPath;
    if (this.appRootPath) {
      const runningMain = path.join(this.appRootPath, 'out', 'main.js');
      if (fs.existsSync(runningMain)) return runningMain;
    }
    return PATHS.CANDIDATE_MAIN_JS_PATHS.find((p) => fs.existsSync(p)) || null;
  }

  private hasInjectedPatch(content: string): boolean {
    return content.includes(PATCH_V5.PATCH_FLAG);
  }

  /** 动态发现会话服务类构造函数锚点（优先 GV_OLD 完整体，漂移时退化为语义签名，兼容 5.0.0 80KB 类体） */
  public resolveSessionClassAnchor(src: string): string | null {
    let idx = src.indexOf(PATCH_V5.GV_OLD);
    if (idx < 0) {
      const defRe = /(?:^|[^\w$.])((?:async\s+)?getV2ReconcileData\([^)]*\)\{)/g;
      const defs: number[] = [];
      let dm: RegExpExecArray | null;
      while ((dm = defRe.exec(src)) !== null) defs.push(dm.index + dm[0].length - dm[1].length);
      if (defs.length !== 1) return null;
      idx = defs[0];
    }
    const win = src.slice(Math.max(0, idx - 80000), idx);
    const classDefRe = /(?:[A-Za-z_$][\w$]*=class(?:\s+extends\s+[A-Za-z_$][\w$.]*)?|class\s+[A-Za-z_$][\w$]*(?:\s+extends\s+[A-Za-z_$][\w$.]*)?)\{constructor\([^)]*\)\{/g;
    let lastAny: string | null = null;
    let lastSession: string | null = null;
    let m: RegExpExecArray | null;
    while ((m = classDefRe.exec(win)) !== null) {
      lastAny = m[0];
      const head = win.slice(m.index, m.index + 1500);
      if (head.includes('this._sessions') || head.includes('this._catalogEpoch') || head.includes('this._v2Subscribers') || head.includes('[CodeBuddySession]')) {
        lastSession = m[0];
      }
    }
    return lastSession || lastAny;
  }

  /** 从已注入过历史结构的主程序文件中还原干净源码 */
  public stripInjectedPatch(content: string): string | null {
    const starts = [content.search(/\/\*__BYOK_V5[\s\S]*?\*\//), content.indexOf('__byokLog(m){')].filter((i) => i >= 0);
    if (starts.length === 0) return null;
    const start = Math.min(...starts);
    const tail = content.slice(start).match(/async restoreSession\(|scheduleRefresh\(e=0\)\{/);
    if (!tail || tail.index === undefined || tail.index <= 0) return null;

    const restored = (content.slice(0, start) + content.slice(start + tail.index))
      .split('globalThis.__cbSession=this;').join('')
      .split('this.startByokWatcher();').join('')
      .replace(/\/\*__BYOK_AE_S__\*\/[\s\S]*?\/\*__BYOK_AE_E__\*\//g, (m) => {
        const orig = m.match(/\/\*__BYOK_ORIG:([\s\S]*?)__\*\//);
        return orig ? orig[1] : m;
      })
      .replace(/\/\*__BYOK_RP_S__\*\/[\s\S]*?\/\*__BYOK_RP_E__\*\//g, (m) => {
        const orig = m.match(/\/\*__BYOK_ORIG:([\s\S]*?)__\*\//);
        return orig ? orig[1] : m;
      })
      .replace(/\/\*__BYOK_PG_S__\*\/[\s\S]*?\/\*__BYOK_PG_E__\*\//g, (m) => {
        const orig = m.match(/\/\*__BYOK_ORIG:([\s\S]*?)__\*\//);
        return orig ? orig[1] : m;
      })
      .replace(/\/\*__BYOK_TS_S__\*\/[\s\S]*?\/\*__BYOK_TS_E__\*\//g, (m) => {
        const orig = m.match(/\/\*__BYOK_ORIG:([\s\S]*?)__\*\//);
        return orig ? orig[1] : m;
      })
      .replace(/\/\*__BYOK_AR_S__\*\/[\s\S]*?\/\*__BYOK_AR_E__\*\//g, (m) => {
        const orig = m.match(/\/\*__BYOK_ORIG:([\s\S]*?)__\*\//);
        return orig ? orig[1] : m;
      })
      .replace(/\/\*__BYOK_SP_S__\*\/[\s\S]*?\/\*__BYOK_SP_E__\*\//g, (m) => {
        const orig = m.match(/\/\*__BYOK_ORIG:([\s\S]*?)__\*\//);
        return orig ? orig[1] : m;
      });

    if (this.hasInjectedPatch(restored) || !this.resolveSessionClassAnchor(restored)) return null;
    if ((restored.match(RESTORE_SIG_RE) || []).length !== 1) return null;
    if ((restored.match(BOOT_ANCHOR_RE) || []).length !== 1) return null;
    return restored;
  }

  public checkPatch(targetPath?: string): PatchCheckResult {
    const mainPath = targetPath || this.locateMainJs();
    if (!mainPath || !fs.existsSync(mainPath)) {
      return { mainJsFound: false, isPatched: false, hasOriginBackup: false, anchorsValid: false, message: t('sw.mainJsNotFound') };
    }
    const originPath = `${mainPath}.byok-origin`;
    const hasOriginBackup = fs.existsSync(originPath);
    let content: string;
    try { content = fs.readFileSync(mainPath, 'utf8'); }
    catch (err: any) { return { mainJsFound: true, mainJsPath: mainPath, isPatched: false, hasOriginBackup, anchorsValid: false, message: t('doctor.mainUnreadable', err.message) }; }

    const hasFlag = this.hasInjectedPatch(content);
    const isPatched = hasFlag && content.includes(PATCH_V5.V5_MARKER);
    const isLegacyV4 = hasFlag && !isPatched;

    let checkTargetContent = content;
    let originUnusable = false;
    let originReadError = '';
    if (isLegacyV4) {
      try {
        const originSrc = fs.readFileSync(originPath, 'utf8');
        if (this.hasInjectedPatch(originSrc)) { originUnusable = true; originReadError = 'origin contains injected patch'; }
        else checkTargetContent = originSrc;
      } catch (err: any) { originUnusable = true; originReadError = err.message; }
    }

    const amCount = this.resolveSessionClassAnchor(checkTargetContent) ? 1 : 0;
    const gvCount = countOccurrences(checkTargetContent, PATCH_V5.GV_OLD);
    const gsCount = countOccurrences(checkTargetContent, PATCH_V5.GS_OLD);
    const restoreCount = (checkTargetContent.match(RESTORE_SIG_RE) || []).length;
    const anchorsValid = isPatched || (!originUnusable && amCount === 1 && restoreCount === 1);

    return {
      mainJsFound: true, mainJsPath: mainPath, isPatched, hasOriginBackup,
      version: isPatched ? PATCH_V5.VERSION : undefined, anchorsValid,
      details: { amCount, gvCount, gsCount, restoreCount, isLegacyV4, originUnusable, originReadError },
      message: isPatched ? t('sw.patched', PATCH_V5.VERSION)
        : isLegacyV4 ? t('sw.upgradeFromV4') : anchorsValid ? t('sw.originalOk') : t('sw.anchorTampered')
    };
  }

  private static _cacheValidHash(src: string): void {
    const key = `${src.length}:${crypto.createHash('sha1').update(src).digest('hex')}`;
    if (PatchEngine._validSyntaxCache.size >= VALID_SYNTAX_CACHE_MAX) PatchEngine._validSyntaxCache.clear();
    PatchEngine._validSyntaxCache.add(key);
  }

  private static _cacheValidFileStat(filePath: string, statSig?: string): void {
    try {
      const sig = statSig ?? (() => { const st = fs.statSync(filePath); return `${st.size}:${st.mtimeMs}`; })();
      if (PatchEngine._validFileStatCache.size >= VALID_SYNTAX_CACHE_MAX) PatchEngine._validFileStatCache.clear();
      PatchEngine._validFileStatCache.set(filePath, sig);
    } catch { /* ignore stat error */ }
  }

  /** 同进程 V8 语法编译校验（绝不执行代码）；遇到 ESM 模块语法返回 null 交由子进程 --check 兜底 */
  private validateSyntaxInProcess(src: string, filename: string): SyntaxCheckResult | null {
    const key = `${src.length}:${crypto.createHash('sha1').update(src).digest('hex')}`;
    if (PatchEngine._validSyntaxCache.has(key)) return { valid: true };
    if (/^\s*(?:import\s|export\s)/m.test(src.slice(0, 4096))) return null;
    try {
      const code = src.startsWith('#!') ? src.replace(/^#![^\r\n]*/, '') : src;
      // 仅调用 V8 语法解析器，不运行代码；包裹为 CommonJS 函数体兼容 top-level return
      new vm.Script(`(function(exports,require,module,__filename,__dirname){${code}\n})`, { filename });
      if (PatchEngine._validSyntaxCache.size >= VALID_SYNTAX_CACHE_MAX) PatchEngine._validSyntaxCache.clear();
      PatchEngine._validSyntaxCache.add(key);
      return { valid: true };
    } catch (err: any) {
      const msg = String(err?.message || err || '');
      if (ESM_SYNTAX_ERR_RE.test(msg)) return null;
      return { valid: false, reason: 'syntax', error: String(err?.stack || msg) };
    }
  }

  /** 子进程 node --check 回退校验（优先宿主 ELECTRON_RUN_AS_NODE 降级系统 node） */
  private validateSyntaxWithSubprocess(filePath: string): SyntaxCheckResult {
    const runners: SyntaxRunner[] = [];
    if (process.execPath) {
      runners.push({ label: '宿主运行时', exe: process.execPath, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    }
    runners.push({ label: '系统 node', exe: 'node', env: process.env });
    const idx = PatchEngine._preferredRunner ? runners.findIndex((r) => r.label === PatchEngine._preferredRunner) : -1;
    if (idx > 0) runners.unshift(runners.splice(idx, 1)[0]);

    const unavailable: string[] = [];
    for (const runner of runners) {
      try {
        child_process.execFileSync(runner.exe, ['--check', filePath], { stdio: 'pipe', timeout: 20000, env: runner.env });
        PatchEngine._preferredRunner = runner.label;
        return { valid: true };
      } catch (err: any) {
        if (err.code === 'ENOENT' || err.code === 'EACCES') { unavailable.push(`${runner.label}: ${err.code}`); continue; }
        if (err.signal === 'SIGTERM') return { valid: false, reason: 'timeout', error: `${runner.label} --check 超时（20s）` };
        const output = decodeOutput(err.stderr) || decodeOutput(err.stdout) || String(err.message || '').trim();
        if (/SyntaxError|MODULE_NOT_FOUND/.test(output)) return { valid: false, reason: 'syntax', error: output };
        unavailable.push(`${runner.label}: ${output.split('\n')[0] || '未知输出'}`);
      }
    }
    return { valid: false, reason: 'no_runtime', error: unavailable.join('; ') || '无可用的 JavaScript 运行时' };
  }

  /** 校验 JS 文件语法：命中文件 stat 缓存零读盘瞬返，否则走同进程 V8 解析，ESM 回退子进程 --check */
  public validateSyntax(filePath: string): SyntaxCheckResult {
    let statSig = '';
    let src: string | null = null;
    try {
      const st = fs.statSync(filePath);
      statSig = `${st.size}:${st.mtimeMs}`;
      if (PatchEngine._validFileStatCache.get(filePath) === statSig) return { valid: true };
      src = fs.readFileSync(filePath, 'utf8');
      const inProc = this.validateSyntaxInProcess(src, filePath);
      if (inProc) {
        if (inProc.valid) PatchEngine._cacheValidFileStat(filePath, statSig);
        return inProc;
      }
    } catch { /* 文件不可读等边界交给子进程分支给出统一错误 */ }
    const subRes = this.validateSyntaxWithSubprocess(filePath);
    if (subRes.valid) {
      if (statSig) PatchEngine._cacheValidFileStat(filePath, statSig);
      if (src !== null) PatchEngine._cacheValidHash(src);
    }
    return subRes;
  }

  private validateSourceInTemp(src: string, mainPath: string, allowNoRuntime: boolean = false): PatchApplyResult | null {
    const inProc = this.validateSyntaxInProcess(src, mainPath);
    if (inProc) {
      return inProc.valid ? null : patchFail(mainPath, t('sw.syntaxCheckFailed'), 'SYNTAX_CHECK_FAILED', inProc.error);
    }
    const validateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddyrelay-validate-'));
    const validateJsPath = path.join(validateDir, `main.tmp_${Date.now()}.js`);
    try {
      fs.writeFileSync(validateJsPath, src, 'utf8');
      const checkRes = this.validateSyntaxWithSubprocess(validateJsPath);
      if (checkRes.valid) { PatchEngine._cacheValidHash(src); return null; }
      if (allowNoRuntime && checkRes.reason === 'no_runtime') return null;
      const msg = checkRes.reason === 'no_runtime' ? t('sw.checkNoRuntime')
        : checkRes.reason === 'timeout' ? t('sw.checkTimeout') : t('sw.syntaxCheckFailed');
      return patchFail(mainPath, msg, checkRes.reason === 'no_runtime' ? 'CHECK_RUNTIME_MISSING' : 'SYNTAX_CHECK_FAILED', checkRes.error);
    } catch (err: any) {
      return patchFail(mainPath, t('sw.writeFailed', err.message), err.code || 'TMP_WRITE_FAILED', err.message);
    } finally {
      try { fs.rmSync(validateDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  private loadCleanSource(mainPath: string, originPath: string, preloadedMain?: string): LoadedCleanSource | PatchApplyResult {
    const originExisted = fs.existsSync(originPath);
    let originReadError = '';
    try {
      const content = preloadedMain !== undefined ? preloadedMain : fs.readFileSync(mainPath, 'utf8');
      let cleanBackup: string | null = null;
      if (originExisted) {
        try {
          const candidate = fs.readFileSync(originPath, 'utf8');
          if (!this.hasInjectedPatch(candidate)) cleanBackup = candidate;
        } catch (err: any) { originReadError = err.message; }
      }
      if (!this.hasInjectedPatch(content)) return { src: content, originToWrite: content, backupCreated: !originExisted, originExisted };
      if (cleanBackup !== null) return { src: cleanBackup, originToWrite: null, backupCreated: false, originExisted };
      const restored = this.stripInjectedPatch(content);
      if (restored === null) return patchFail(mainPath, t('sw.sourceRestoreFailed'), 'SOURCE_RESTORE_FAILED', originReadError || undefined);
      return { src: restored, originToWrite: restored, backupCreated: !originExisted, originExisted };
    } catch (err: any) {
      const msg = isPermissionError(err) ? t('sw.writePermissionDenied') : t('sw.backupFailed', err.message);
      return patchFail(mainPath, msg, err.code || 'ORIGIN_BACKUP_FAILED', err.message);
    }
  }

  private applyPatchTransforms(cleanSrc: string, mainPath: string): { patchedSrc: string; skipNotes: string[] } | PatchApplyResult {
    let src = cleanSrc;
    const sessionAnchor = this.resolveSessionClassAnchor(src);
    if (!sessionAnchor || countOccurrences(src, sessionAnchor) !== 1) return patchFail(mainPath, t('sw.anchorAmMissing'), 'AM_ANCHOR_MISSING');
    src = src.replace(sessionAnchor, () => sessionAnchor + PATCH_V5.SESSION_HOOK);

    const optionalMissing: string[] = [];
    if (src.includes(PATCH_V5.GV_OLD)) src = src.replace(PATCH_V5.GV_OLD, () => PATCH_V5.GV_NEW);
    else optionalMissing.push('getV2ReconcileData');
    if (src.includes(PATCH_V5.GS_OLD)) src = src.replace(PATCH_V5.GS_OLD, () => PATCH_V5.GS_NEW);
    else optionalMissing.push('getSessions');
    const skipNotes = optionalMissing.length > 0 ? [t('sw.optionalAnchorSkipped', optionalMissing.join(', '))] : [];

    const restoreMatches = src.match(RESTORE_SIG_RE) || [];
    if (restoreMatches.length !== 1) return patchFail(mainPath, t('sw.anchorRestoreMissing'), 'RESTORE_ANCHOR_MISSING');
    src = src.replace(restoreMatches[0], () => PATCH_V5.WATCHER_METHODS + restoreMatches[0]);

    if ((src.match(BOOT_ANCHOR_RE) || []).length !== 1) return patchFail(mainPath, t('sw.anchorRestoreMissing'), 'WATCHER_BOOT_ANCHOR_MISSING');
    src = src.replace(BOOT_ANCHOR_RE, (m0) => m0 + 'this.startByokWatcher();');

    // 5.x 可选原地热切守卫：同域同租户热切时不自增 authorityEpoch、不重启 ReadPlane 本地历史 worker（旧版/合成宿主无匹配时静默跳过，不污染 skipNotes）
    if (AUTH_EPOCH_5X_RE.test(src)) {
      src = src.replace(AUTH_EPOCH_5X_RE, (full, pre, sessVar, bVar, nVar, aVar) => {
        const origTail = `${bVar}!==${nVar}&&(${nVar}=${bVar},${aVar}++,this.currentNativeChatAuthorityEpoch=${aVar});`;
        return `${pre}/*__BYOK_AE_S__*//*__BYOK_ORIG:${origTail}__*/${bVar}!==${nVar}&&(globalThis.__byokIsInPlace?.(${sessVar})?(${nVar}=${bVar}):(${nVar}=${bVar},${aVar}++,this.currentNativeChatAuthorityEpoch=${aVar}));/*__BYOK_AE_E__*/`;
      });
    }
    if (READ_PLANE_5X_RE.test(src)) {
      src = src.replace(READ_PLANE_5X_RE, (full, pre, sessVar, curVar, prevVar, resetExpr) => {
        const origTail = `${curVar}!==${prevVar}&&(${prevVar}=${curVar},${resetExpr})})`;
        return `${pre}/*__BYOK_RP_S__*//*__BYOK_ORIG:${origTail}__*/${curVar}!==${prevVar}&&(globalThis.__byokIsInPlace?.(${sessVar})?(${prevVar}=${curVar}):(${prevVar}=${curVar},${resetExpr}))})/*__BYOK_RP_E__*/`;
      });
    }
    if (PRINCIPAL_GUARD_5X_RE.test(src)) {
      src = src.replace(PRINCIPAL_GUARD_5X_RE, (full, pre, eVar, tVar, condExpr, post) => {
        return `${pre}/*__BYOK_PG_S__*//*__BYOK_ORIG:${condExpr}__*/${condExpr}&&!(globalThis.__byokInPlace&&Date.now()<=globalThis.__byokInPlace.until&&${eVar}.userId===globalThis.__byokInPlace.uid)/*__BYOK_PG_E__*/${post}`;
      });
    }
    // 5.x 防吊销加固（全可选语义守卫，老版/合成宿主静默跳过）：
    // (a) AuthMainService.doRefreshSession 刷新成功后原子回推最新 RT/AT 至 byok-token-sync.json，消除双端脑裂
    if (REFRESH_SYNC_5X_RE.test(src)) {
      src = src.replace(REFRESH_SYNC_5X_RE, (_full, pre, nVar, post) => {
        return `${pre}/*__BYOK_TS_S__*//*__BYOK_ORIG:${post}__*/this.__byokWriteTokenSync?.(${nVar}),${post}/*__BYOK_TS_E__*/`;
      });
    }
    // (b) authResumeRefresh：expiresAt 尚余 >24h 时抑制休眠唤醒 5 分钟无意义强刷，避免白白消耗一次性 RT
    if (RESUME_REFRESH_5X_RE.test(src)) {
      src = src.replace(RESUME_REFRESH_5X_RE, (_full, pre, _eVar, tVar, iVar, _rVar, condExpr, post) => {
        return `${pre}/*__BYOK_AR_S__*//*__BYOK_ORIG:${condExpr}__*/(${iVar}<=0||${iVar}-${tVar}<=864e5)&&${condExpr}/*__BYOK_AR_E__*/${post}`;
      });
    }
    // (c) sessionPresence：BYOK 热切防抖窗口内延迟 45s 上报 sessions/report，降低高频切号同设备指纹上报频率
    if (SESSION_PRESENCE_5X_RE.test(src)) {
      src = src.replace(SESSION_PRESENCE_5X_RE, (_full, pre, delayExpr, post) => {
        return `${pre}/*__BYOK_SP_S__*//*__BYOK_ORIG:${delayExpr}__*/(globalThis.__byokInPlace&&Date.now()<=globalThis.__byokInPlace.until?45e3:(${delayExpr}))/*__BYOK_SP_E__*/${post}`;
      });
    }
    return { patchedSrc: src, skipNotes };
  }

  private resolveStageRoot(): string {
    if (this.stagedPatchDir) return this.stagedPatchDir;
    try { fs.mkdirSync(PATHS.RELAY_DIR, { recursive: true }); return path.join(PATHS.RELAY_DIR, 'pending-patch'); }
    catch { return path.join(os.tmpdir(), 'buddyrelay-pending-patch'); }
  }

  public buildElevationPlan(
    mainPath: string, originPath: string, originToWrite: string | null, patchedSrc: string, backupCreated: boolean
  ): ElevationPlan {
    const dir = this.resolveStageRoot();
    fs.mkdirSync(dir, { recursive: true });
    const stagedMainPath = path.join(dir, 'main.patched.js');
    atomicWriteFileSync(stagedMainPath, patchedSrc);
    let stagedOriginPath: string | undefined;
    if (originToWrite !== null) {
      stagedOriginPath = path.join(dir, 'main.byok-origin');
      atomicWriteFileSync(stagedOriginPath, originToWrite);
    }
    return { mainJsPath: mainPath, originPath: stagedOriginPath ? originPath : undefined, stagedMainPath, stagedOriginPath, backupCreated };
  }

  private commitOrStage(
    mainPath: string, originPath: string, originToWrite: string | null, targetSrc: string, backupCreated: boolean, originExisted: boolean
  ): PatchApplyResult | null {
    let wroteNewOrigin = false;
    try {
      if (originToWrite !== null) { atomicWriteFileSync(originPath, originToWrite); wroteNewOrigin = !originExisted; }
      atomicWriteFileSync(mainPath, targetSrc);
      return null;
    } catch (err: any) {
      if (wroteNewOrigin) { try { fs.unlinkSync(originPath); } catch { /* ignore */ } }
      if (isPermissionError(err)) {
        try {
          const plan = this.buildElevationPlan(mainPath, originPath, originToWrite, targetSrc, backupCreated);
          return patchFail(mainPath, t('sw.writePermissionDenied'), 'NEEDS_ELEVATION', err.message, { needsElevation: true, elevationPlan: plan });
        } catch (stageErr: any) {
          return patchFail(mainPath, t('sw.writePermissionDenied'), 'NEEDS_ELEVATION_STAGE_FAILED', `${err.message} | stage: ${stageErr.message}`);
        }
      }
      return patchFail(mainPath, t('sw.writeFailed', err.message), err.code || 'MAIN_WRITE_FAILED', err.message, { backupCreated });
    }
  }

  private static _cacheHealthyPatchStat(filePath: string, statSig?: string): void {
    try {
      const sig = statSig ?? (() => { const st = fs.statSync(filePath); return `${st.size}:${st.mtimeMs}`; })();
      if (PatchEngine._healthyPatchStatCache.size >= VALID_SYNTAX_CACHE_MAX) PatchEngine._healthyPatchStatCache.clear();
      PatchEngine._healthyPatchStatCache.set(filePath, sig);
    } catch { /* ignore stat error */ }
  }

  private validateTextForCompanion(src: string, filePath: string): SyntaxCheckResult {
    const inProc = this.validateSyntaxInProcess(src, filePath);
    if (inProc) return inProc;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddyrelay-comp-'));
    const ext = path.extname(filePath) || '.js';
    const tmpFile = path.join(tmpDir, `check${ext === '.js' ? '.mjs' : ext}`);
    try {
      fs.writeFileSync(tmpFile, src, 'utf8');
      return this.validateSyntaxWithSubprocess(tmpFile);
    } catch (err: any) {
      return { valid: false, reason: 'syntax', error: err?.message || String(err) };
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  public checkCompanionStatus(targetPath?: string): { detected: number; active: number; details: string[] } {
    const mainPath = targetPath || this.locateMainJs();
    return mainPath ? checkCompanionPatches(mainPath) : { detected: 0, active: 0, details: [] };
  }

  /** 检查并自愈 main.js Patch v5 + 5.x 配套热换凭证补丁（命中健康 stat 缓存免读盘瞬返） */
  public healPatch(targetPath?: string): PatchApplyResult {
    if (!targetPath && !this.customMainJsPath && !isSupportedCodeBuddyHost()) {
      return patchFail('', t('sw.unsupportedHost', getHostAppName()), 'UNSUPPORTED_HOST');
    }
    const mainPath = targetPath || this.locateMainJs();
    if (!mainPath || !fs.existsSync(mainPath)) return patchFail(mainPath || '', t('sw.cannotLocate'), 'MAIN_JS_NOT_FOUND');

    const originPath = `${mainPath}.byok-origin`;
    const runCompanionHeal = (stageRoot?: string) =>
      healCompanionPatches(mainPath, (src, fp) => this.validateTextForCompanion(src, fp), stageRoot);

    let mainStatSig = '';
    try {
      const st = fs.statSync(mainPath);
      mainStatSig = `${st.size}:${st.mtimeMs}`;
      if (PatchEngine._healthyPatchStatCache.get(mainPath) === mainStatSig) {
        const comp = runCompanionHeal();
        return {
          success: true, mainJsPath: mainPath, backupCreated: fs.existsSync(originPath),
          repatched: comp.repatchedCount > 0, companionSummary: comp,
          message: comp.repatchedCount > 0 ? t('sw.patchDone') : t('sw.patchHealthy')
        };
      }
    } catch { /* fall through */ }

    let mainContent: string | undefined;
    try { mainContent = fs.readFileSync(mainPath, 'utf8'); } catch { /* fall through */ }

    if (mainContent !== undefined && this.hasInjectedPatch(mainContent) && mainContent.includes(PATCH_V5.V5_MARKER)) {
      const syntaxCheck = this.validateSyntaxInProcess(mainContent, mainPath) || this.validateSyntaxWithSubprocess(mainPath);
      if (syntaxCheck.valid || syntaxCheck.reason === 'no_runtime') {
        if (syntaxCheck.valid && mainStatSig) {
          PatchEngine._cacheValidFileStat(mainPath, mainStatSig);
          PatchEngine._cacheHealthyPatchStat(mainPath, mainStatSig);
        }
        const comp = runCompanionHeal();
        return {
          success: true, mainJsPath: mainPath, backupCreated: fs.existsSync(originPath),
          repatched: comp.repatchedCount > 0, companionSummary: comp,
          message: comp.repatchedCount > 0 ? t('sw.patchDone') : (syntaxCheck.valid ? t('sw.patchHealthy') : t('sw.patchHealthyNoCheck')),
          detail: syntaxCheck.valid ? undefined : syntaxCheck.error
        };
      }
    }

    const loaded = this.loadCleanSource(mainPath, originPath, mainContent);
    if ('success' in loaded) return loaded;
    const transformed = this.applyPatchTransforms(loaded.src, mainPath);
    if ('success' in transformed) return transformed;
    const syntaxErr = this.validateSourceInTemp(transformed.patchedSrc, mainPath, false);
    if (syntaxErr) return syntaxErr;
    const writeErr = this.commitOrStage(mainPath, originPath, loaded.originToWrite, transformed.patchedSrc, loaded.backupCreated, loaded.originExisted);
    if (writeErr) {
      if (writeErr.needsElevation && writeErr.elevationPlan) {
        const comp = runCompanionHeal(path.dirname(writeErr.elevationPlan.stagedMainPath));
        if (comp.needsElevationItems.length > 0) writeErr.elevationPlan.companionCopies = comp.needsElevationItems;
        writeErr.companionSummary = comp;
      }
      return writeErr;
    }
    const comp = runCompanionHeal();
    PatchEngine._cacheValidFileStat(mainPath);
    PatchEngine._cacheHealthyPatchStat(mainPath);

    return {
      success: true, mainJsPath: mainPath, backupCreated: loaded.backupCreated, repatched: true, companionSummary: comp,
      message: transformed.skipNotes.length > 0 ? `${t('sw.patchDone')} ${transformed.skipNotes.join(' ')}` : t('sw.patchDone')
    };
  }

  /** 从 .byok-origin 备份或剥离注入体还原干净 main.js（同步还原 5.x 配套热切文件） */
  public restoreOriginal(targetPath?: string): PatchApplyResult {
    const mainPath = targetPath || this.locateMainJs();
    if (!mainPath || !fs.existsSync(mainPath)) return patchFail(mainPath || '', t('sw.cannotLocate'), 'MAIN_JS_NOT_FOUND');
    restoreCompanionPatches(mainPath);
    const originPath = `${mainPath}.byok-origin`;
    const originExisted = fs.existsSync(originPath);
    let content: string;
    try { content = fs.readFileSync(mainPath, 'utf8'); }
    catch (err: any) { return patchFail(mainPath, t('doctor.mainUnreadable', err.message), err.code || 'MAIN_READ_FAILED', err.message, { backupCreated: originExisted }); }
    if (!this.hasInjectedPatch(content)) {
      return { success: true, mainJsPath: mainPath, backupCreated: originExisted, repatched: false, message: t('sw.originalOk') };
    }

    let cleanSrc: string | null = null;
    if (originExisted) {
      try { const cand = fs.readFileSync(originPath, 'utf8'); if (!this.hasInjectedPatch(cand)) cleanSrc = cand; } catch { /* fallback */ }
    }
    if (cleanSrc === null) cleanSrc = this.stripInjectedPatch(content);
    if (cleanSrc === null) return patchFail(mainPath, t('sw.sourceRestoreFailed'), 'SOURCE_RESTORE_FAILED', undefined, { backupCreated: originExisted });

    const syntaxErr = this.validateSourceInTemp(cleanSrc, mainPath, true);
    if (syntaxErr) return syntaxErr;
    const writeErr = this.commitOrStage(mainPath, originPath, null, cleanSrc, originExisted, originExisted);
    if (writeErr) return writeErr;
    return { success: true, mainJsPath: mainPath, backupCreated: originExisted, repatched: true, message: t('sw.originalOk') };
  }

  /** 按需单次系统原生提权落地补丁并做磁盘字节级核验 */
  public async applyElevatedPatch(plan: ElevationPlan): Promise<ElevatedApplyResult> {
    if (!plan || !plan.mainJsPath || !plan.stagedMainPath || !fs.existsSync(plan.stagedMainPath)) {
      return elevateFail(plan?.mainJsPath || '', t('sw.elevateFailed', 'staged patch missing'), 'STAGED_PATCH_MISSING');
    }

    let expectedBytes: Buffer;
    try {
      expectedBytes = fs.readFileSync(plan.stagedMainPath);
      const text = expectedBytes.toString('utf8');
      if (!text.includes(PATCH_V5.PATCH_FLAG) || !text.includes(PATCH_V5.V5_MARKER)) {
        return elevateFail(plan.mainJsPath, t('sw.elevateFailed', 'staged patch missing V5 marker'), 'STAGED_PATCH_INVALID');
      }
      const syntaxRes = this.validateSyntaxInProcess(text, plan.stagedMainPath) || this.validateSyntaxWithSubprocess(plan.stagedMainPath);
      if (!syntaxRes.valid && syntaxRes.reason !== 'no_runtime') {
        return elevateFail(plan.mainJsPath, t('sw.syntaxCheckFailed'), 'SYNTAX_CHECK_FAILED', syntaxRes.error);
      }
    } catch (err: any) {
      return elevateFail(plan.mainJsPath, t('sw.elevateFailed', err.message), 'STAGED_PATCH_READ_FAILED', err.message);
    }

    const runRes = await this.executeElevation(plan);
    if ('success' in runRes) return runRes;
    if (runRes.cancelled) return elevateFail(plan.mainJsPath, t('sw.elevateCancelled'), 'ELEVATION_CANCELLED', undefined, true);
    if (runRes.stderr?.startsWith('ENOENT:')) {
      return elevateFail(plan.mainJsPath, t('sw.elevateUnsupported', runRes.stderr.slice(7)), 'ELEVATION_TOOL_MISSING', runRes.stderr);
    }
    if (runRes.code !== 0) {
      return elevateFail(plan.mainJsPath, t('sw.elevateFailed', runRes.stderr || `exit ${runRes.code}`), 'ELEVATION_FAILED', runRes.stderr || runRes.stdout);
    }

    try {
      const actualBytes = fs.readFileSync(plan.mainJsPath);
      const patchedCheck = this.checkPatch(plan.mainJsPath);
      const originReady = !plan.stagedOriginPath || !plan.originPath || fs.existsSync(plan.originPath);
      let companionOk = true;
      let companionDetail = '';
      for (const item of plan.companionCopies || []) {
        const exp = fs.readFileSync(item.stagedPath);
        const act = fs.readFileSync(item.targetPath);
        const itemOriginOk = !item.stagedOriginPath || !item.originPath || fs.existsSync(item.originPath);
        if (Buffer.compare(act, exp) !== 0 || !itemOriginOk) {
          companionOk = false;
          companionDetail = `companion(${item.id}): byteMatch=${Buffer.compare(act, exp) === 0}, originReady=${itemOriginOk}`;
          break;
        }
      }
      if (Buffer.compare(actualBytes, expectedBytes) !== 0 || !patchedCheck.isPatched || !originReady || !companionOk) {
        return elevateFail(
          plan.mainJsPath, t('sw.elevateVerifyFailed'), 'ELEVATION_VERIFY_FAILED',
          `byteMatch=${Buffer.compare(actualBytes, expectedBytes) === 0}, isPatched=${patchedCheck.isPatched}, originReady=${originReady}${companionDetail ? ', ' + companionDetail : ''}`
        );
      }
    } catch (err: any) {
      return elevateFail(plan.mainJsPath, t('sw.elevateVerifyFailed'), 'ELEVATION_VERIFY_FAILED', err.message);
    }

    for (const f of [plan.stagedMainPath, plan.stagedOriginPath]) {
      if (f) try { fs.unlinkSync(f); } catch { /* ignore */ }
    }
    for (const item of plan.companionCopies || []) {
      for (const f of [item.stagedPath, item.stagedOriginPath]) {
        if (f) try { fs.unlinkSync(f); } catch { /* ignore */ }
      }
    }
    return { success: true, mainJsPath: plan.mainJsPath, message: t('sw.elevateSuccess') };
  }

  private async executeElevation(plan: ElevationPlan): Promise<ElevateRunResult | ElevatedApplyResult> {
    if (this.customElevateRunner) {
      try { return await this.customElevateRunner(plan); }
      catch (err: any) { return elevateFail(plan.mainJsPath, t('sw.elevateFailed', err.message), 'ELEVATE_RUNNER_THROW', err.message); }
    }
    const runDir = fs.mkdtempSync(path.join(path.dirname(plan.stagedMainPath), 'elevate-run-'));
    const artifacts = buildElevationArtifacts(process.platform, plan, runDir);
    try {
      atomicWriteFileSync(
        artifacts.scriptPath,
        process.platform === 'win32' ? '\uFEFF' + artifacts.scriptContent : artifacts.scriptContent,
        { encoding: 'utf8', mode: process.platform === 'win32' ? 0o644 : 0o700 }
      );
      return await new Promise<ElevateRunResult>((resolve) => {
        child_process.execFile(artifacts.command, artifacts.commandArgs, { timeout: 120_000, windowsHide: true }, (err: any, stdout, stderr) => {
          let errLog = '';
          try { if (fs.existsSync(artifacts.errLogPath)) errLog = fs.readFileSync(artifacts.errLogPath, 'utf8').trim(); } catch { /* ignore */ }
          const outStr = String(stdout || '').trim();
          const errStr = [String(stderr || '').trim(), errLog, String(err?.message || '').trim()].filter(Boolean).join(' | ');
          if (!err) { resolve({ code: 0, stdout: outStr, stderr: errStr }); return; }
          if (err.code === 'ENOENT') { resolve({ code: -1, stdout: outStr, stderr: `ENOENT:${artifacts.command}` }); return; }
          const exitCode = typeof err.code === 'number' ? err.code : 1;
          const cancelled = exitCode === 126 || /canceled|cancelled|用户已取消|操作已被用户取消|-128/i.test(errStr);
          resolve({ code: exitCode, cancelled, stdout: outStr, stderr: errStr });
        });
      });
    } finally {
      try { fs.rmSync(runDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}
