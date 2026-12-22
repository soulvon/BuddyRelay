import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface ActiveTurnInfo {
  active: boolean;
  sessionFile?: string;
  lastType?: string;
  ageMs?: number;
}

export interface WaitTurnIdleOptions {
  projectsDir?: string;
  activeWindowMs?: number;
  maxWaitMs?: number;
  pollMs?: number;
  settleMs?: number;
}

/** 标志一轮 Agent 对话已进入稳定空闲态的 jsonl 尾行类型 */
const IDLE_TERMINAL_TYPES = new Set<string>([
  'acp-terminal-state',
  'context-usage',
  'file-history-snapshot',
  'session-meta',
  'ai-title',
  'resend-fork-notice'
]);

const DEFAULT_PROJECTS_DIR = path.join(os.homedir(), '.codebuddy', 'projects');
const TAIL_READ_BYTES = 8192;

function readLastJsonRecordType(filePath: string): string | null {
  let fd: number | null = null;
  try {
    const st = fs.statSync(filePath);
    if (st.size <= 0) return null;
    const readSize = Math.min(st.size, TAIL_READ_BYTES);
    const buf = Buffer.allocUnsafe(readSize);
    fd = fs.openSync(filePath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, readSize, st.size - readSize);
    const tail = buf.toString('utf8', 0, bytesRead);
    const lines = tail.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      if (!trimmed || !trimmed.startsWith('{')) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj.type === 'string') return obj.type;
      } catch {
        // 忽略截断的首行，继续向前回看
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * 轻量探测本地 CodeBuddy 是否有活跃输出中的 Agent Turn。
 * 原理：CodeBuddy 5.x 在 Turn 运行中持续向 ~/.codebuddy/projects/<ws>/<sid>.jsonl 追加
 * reasoning / function_call / function_call_result / message；Turn 结束时立即追加
 * acp-terminal-state / context-usage。仅扫近期修改的 .jsonl 文件尾 8KB，耗时 < 2ms。
 */
export function detectActiveTurn(options?: { projectsDir?: string; activeWindowMs?: number; nowMs?: number }): ActiveTurnInfo {
  const projectsDir = options?.projectsDir || DEFAULT_PROJECTS_DIR;
  const activeWindowMs = options?.activeWindowMs ?? 15_000;
  const now = options?.nowMs ?? Date.now();

  let projectDirs: fs.Dirent[];
  try {
    projectDirs = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return { active: false };
  }

  let newest: { file: string; mtimeMs: number } | null = null;
  for (const dirent of projectDirs) {
    if (!dirent.isDirectory()) continue;
    const dirPath = path.join(projectsDir, dirent.name);
    let entries: string[];
    try {
      entries = fs.readdirSync(dirPath);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith('.jsonl')) continue;
      const fullPath = path.join(dirPath, name);
      try {
        const st = fs.statSync(fullPath);
        const ageMs = now - st.mtimeMs;
        if (ageMs >= -5000 && ageMs <= activeWindowMs && (!newest || st.mtimeMs > newest.mtimeMs)) {
          newest = { file: fullPath, mtimeMs: st.mtimeMs };
        }
      } catch { /* ignore */ }
    }
  }

  if (!newest) return { active: false };
  const lastType = readLastJsonRecordType(newest.file);
  const clampedAge = Math.max(0, now - newest.mtimeMs);
  if (!lastType || IDLE_TERMINAL_TYPES.has(lastType)) {
    return { active: false, sessionFile: newest.file, lastType: lastType || undefined, ageMs: clampedAge };
  }
  return { active: true, sessionFile: newest.file, lastType, ageMs: clampedAge };
}

/**
 * 等待当前活跃 Turn 落回空闲态（用于被动 6004/429 切换或额度守卫安全避让）。
 * 返回 waited=true 表示等到了空闲，timedOut=true 表示达到 maxWaitMs 上限。
 */
export async function waitForTurnIdle(options?: WaitTurnIdleOptions): Promise<{ idle: boolean; waitedMs: number; timedOut: boolean }> {
  const maxWaitMs = Math.max(0, options?.maxWaitMs ?? 2500);
  const pollMs = Math.max(50, options?.pollMs ?? 200);
  const settleMs = Math.max(0, options?.settleMs ?? 0);
  const start = Date.now();

  while (true) {
    const info = detectActiveTurn({ projectsDir: options?.projectsDir, activeWindowMs: options?.activeWindowMs });
    if (!info.active) {
      if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
      return { idle: true, waitedMs: Date.now() - start, timedOut: false };
    }
    const elapsed = Date.now() - start;
    if (elapsed >= maxWaitMs) {
      return { idle: false, waitedMs: elapsed, timedOut: true };
    }
    await new Promise((r) => setTimeout(r, Math.min(pollMs, maxWaitMs - elapsed)));
  }
}
