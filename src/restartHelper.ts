import * as fs from 'fs';
import * as path from 'path';
import * as child_process from 'child_process';
import { PATHS } from './constants';
import { atomicWriteFileSync } from './atomicFile';

/** 收集重启后需等待退出的进程 PID（父进程、当前进程与 Electron 主进程 VSCODE_PID） */
export function collectRestartWaitPids(
  env: NodeJS.ProcessEnv = process.env, currentPid: number = process.pid, parentPid: number = process.ppid
): number[] {
  return Array.from(new Set([parentPid, currentPid, Number(env?.VSCODE_PID)].filter((n) => Number.isInteger(n) && n > 1)));
}

/** 推导桌面宿主可执行文件路径（优先 appRoot 上层真实 GUI 可执行文件，防扩展宿主 execPath 落到 node/helper） */
export function resolveHostGuiExecutable(execPath?: string, appRoot?: string): string {
  const raw = String(execPath || process.execPath || '').trim();
  if (process.platform === 'win32' && appRoot) {
    const base = path.basename(raw).toLowerCase();
    if (!raw || base === 'node.exe' || base.includes('helper')) {
      const installDir = path.dirname(path.dirname(appRoot));
      for (const name of ['CodeBuddy CN.exe', 'CodeBuddy.exe', 'WorkBuddy Code CN.exe', 'WorkBuddy.exe']) {
        const cand = path.join(installDir, name);
        try { if (fs.existsSync(cand)) return cand; } catch { /* ignore */ }
      }
    }
  }
  return raw;
}

/** 生成脱离宿主的 restart-helper.js 源码（拉起 GUI 前清除 ELECTRON_RUN_AS_NODE 与 VSCODE_*，支持按需携带恢复工作区参数） */
export function buildRestartHelperSource(logPath?: string): string {
  const logPathExpr = logPath ? JSON.stringify(logPath) : "process.argv[5] || path.join(__dirname, 'restart-helper.log')";
  return [
    "const { spawn } = require('child_process');",
    "const fs = require('fs'), path = require('path'), os = require('os');",
    "const pidList = String(process.argv[2] || '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 1 && n !== process.pid);",
    'const exe = process.argv[3], macBundle = process.argv[4] || "";',
    `const logPath = ${logPathExpr};`,
    "let extraArgs = []; try { const parsed = JSON.parse(process.argv[6] || '[]'); if (Array.isArray(parsed)) extraArgs = parsed.filter((x) => typeof x === 'string' && x.length > 0); } catch (_) {}",
    'const pollMs = Math.max(50, Number(process.env.BUDDY_RELAY_HELPER_POLL_MS) || 400);',
    'const settleMs = Math.max(50, Number(process.env.BUDDY_RELAY_HELPER_SETTLE_MS) || 1800);',
    'const verifyMs = Math.max(100, Number(process.env.BUDDY_RELAY_HELPER_VERIFY_MS) || 2000);',
    'const retryDelayMs = Math.max(50, Number(process.env.BUDDY_RELAY_HELPER_RETRY_MS) || 2000);',
    'const maxAttempts = 4;',
    "const STALE_ENV = ['ELECTRON_RUN_AS_NODE','ELECTRON_ENABLE_LOGGING','VSCODE_PID','VSCODE_IPC_HOOK','VSCODE_IPC_HOOK_EXTHOST','VSCODE_ESM_ENTRYPOINT','VSCODE_AMD_ENTRYPOINT','VSCODE_CODE_CACHE_PATH','VSCODE_NLS_CONFIG','VSCODE_L10N_BUNDLE_LOCATION','VSCODE_HANDLES_UNCAUGHT_ERRORS','VSCODE_CRASH_REPORTER_PROCESS_TYPE','VSCODE_CRASH_REPORTER_SANDBOX_SUPPORT','VSCODE_CWD','NODE_CHANNEL_FD','NODE_CHANNEL_SERIALIZATION_MODE','BUDDY_RELAY_HELPER_POLL_MS','BUDDY_RELAY_HELPER_SETTLE_MS','BUDDY_RELAY_HELPER_VERIFY_MS','BUDDY_RELAY_HELPER_RETRY_MS'];",
    "const log = (m) => { try { fs.appendFileSync(logPath, Date.now() + ' ' + m + '\\n'); } catch (_) {} };",
    "const isPidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); } };",
    "const buildCleanEnv = () => { const env = { ...process.env, ELECTRON_NO_ATTACH_CONSOLE: '1' }; for (const k of STALE_ENV) delete env[k]; return env; };",
    'const resolveCwd = () => { if (!macBundle && exe) { const d = path.dirname(exe); try { if (d && fs.existsSync(d)) return d; } catch (_) {} } return os.homedir(); };',
    'const launchApp = (attempt) => {',
    "  const opts = { detached: true, stdio: 'ignore', windowsHide: false, cwd: resolveCwd(), env: buildCleanEnv() };",
    '  let settled = false, child;',
    "  try { child = macBundle ? spawn('open', ['-n', '-a', macBundle, ...(extraArgs.length ? ['--args', ...extraArgs] : [])], opts) : spawn(exe, extraArgs, opts); }",
    "  catch (e) { log('relaunch-failed attempt=' + attempt + ' ' + e.message); process.exit(1); return; }",
    '  const done = (ok, msg, retry) => {',
    '    if (settled) return; settled = true; clearTimeout(timer);',
    '    log(msg);',
    '    if (retry && attempt < maxAttempts) { setTimeout(() => launchApp(attempt + 1), retryDelayMs); return; }',
    '    if (ok) try { child.unref(); } catch (_) {}',
    '    process.exit(ok ? 0 : 1);',
    '  };',
    '  const timer = setTimeout(() => done(true, (macBundle ? "relaunched-mac" : "relaunched") + " attempt=" + attempt + (macBundle ? "" : " pid=" + (child.pid || 0)), false), macBundle ? Math.min(verifyMs, 1000) : verifyMs);',
    "  child.on('error', (err) => done(false, (macBundle ? 'relaunch-mac-error ' : 'relaunch-error attempt=' + attempt + ' ') + err.message, !macBundle));",
    "  child.on('exit', (code, sig) => macBundle ? done(code === 0, code === 0 ? 'relaunched-mac attempt=' + attempt : 'relaunch-mac-exit code=' + code, false) : done(code === 0 && attempt >= 2, 'relaunch-early-exit attempt=' + attempt + ' code=' + code + ' signal=' + sig, true));",
    '};',
    "log('wait pids=' + pidList.join(',') + ' exe=' + exe + (extraArgs.length ? ' args=' + JSON.stringify(extraArgs) : ''));",
    'const t0 = Date.now();',
    'const waitTimer = setInterval(() => {',
    '  const alive = pidList.some(isPidAlive);',
    '  if (alive && Date.now() - t0 < 120000) return;',
    '  clearInterval(waitTimer);',
    "  if (!alive) setTimeout(() => launchApp(1), settleMs); else { log('timeout waiting exit'); process.exit(0); }",
    '}, pollMs);',
    ''
  ].join('\n');
}

export function spawnIdeRestartHelper(
  relayDir: string,
  options?: { env?: NodeJS.ProcessEnv; execPath?: string; appRoot?: string; restoreArgs?: string[]; onLog?: (msg: string) => void }
): { helperPath: string; pid?: number } {
  const dir = relayDir || PATHS.RELAY_DIR;
  const helperPath = path.join(dir, 'restart-helper.js');
  const logPath = path.join(dir, 'restart-helper.log');
  try {
    const env = options?.env || process.env;
    const nodeRunner = options?.execPath || process.execPath;
    const guiExe = resolveHostGuiExecutable(nodeRunner, options?.appRoot);
    const waitPids = collectRestartWaitPids(env, process.pid, process.ppid);
    if (waitPids.length === 0 || !guiExe) return { helperPath };
    fs.mkdirSync(dir, { recursive: true });
    let macAppBundle = '';
    if (process.platform === 'darwin') {
      const target = guiExe.includes('.app/Contents/') ? guiExe : (options?.appRoot || '');
      const idx = target.indexOf('.app/Contents/');
      if (idx > 0) macAppBundle = target.slice(0, idx + 4);
    }
    const restoreArgs = Array.isArray(options?.restoreArgs)
      ? options!.restoreArgs.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
      : [];
    atomicWriteFileSync(helperPath, buildRestartHelperSource(logPath), { encoding: 'utf8', mode: 0o600 });
    const spawnArgs = [helperPath, waitPids.join(','), guiExe, macAppBundle, logPath, JSON.stringify(restoreArgs)];
    const child = child_process.spawn(nodeRunner, spawnArgs, {
      detached: true, stdio: 'ignore', windowsHide: true, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }
    });
    child.unref();
    options?.onLog?.(`spawned restart helper pid=${child.pid ?? 'unknown'} waitPids=${waitPids.join(',')}`);
    return { helperPath, pid: child.pid };
  } catch (err: any) {
    options?.onLog?.(`spawn restart helper failed: ${err?.message || err}`);
    return { helperPath };
  }
}
