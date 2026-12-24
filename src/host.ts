import type { HostEdition } from './types';

export type { HostEdition } from './types';

/** 惰性安全加载 vscode 模块（纯 Node 离线测试或独立运行时返回 null） */
export function getVscodeSafe(): any | null {
  try { return require('vscode'); } catch { return null; }
}

/** 返回当前运行宿主应用名（纯 Node 离线环境下返回空串） */
export function getHostAppName(): string {
  return String(getVscodeSafe()?.env?.appName || '').trim();
}

/**
 * 判断当前是否运行在受支持的 CodeBuddy / WorkBuddy IDE 宿主中。
 * 纯 Node 离线测试环境（appName 为空）放行；若明确识别为 Visual Studio Code / Cursor 等非 CodeBuddy 宿主则返回 false。
 */
export function isSupportedCodeBuddyHost(appName?: string): boolean {
  const name = (appName !== undefined ? String(appName) : getHostAppName()).trim().toLowerCase();
  if (!name) return true;
  return name.includes('codebuddy') || name.includes('workbuddy');
}

/**
 * 宿主版本探测: "CodeBuddy CN" 与 WorkBuddy 为国内版, "CodeBuddy"(国际) 为国际版。
 * 无法判定时按国内处理 —— 功能降级只发生在"确认国际"分支, 不误伤主场景。
 */
export function detectHostEdition(): HostEdition {
  const name = getHostAppName().toLowerCase();
  if (!name || name.includes('workbuddy')) return 'cn';
  if (name.includes('codebuddy')) return name.includes('cn') ? 'cn' : 'intl';
  return 'cn';
}

export { isCnAccount } from './domain';
export { getCodeBuddyBaseUrl, resolveHostDataDirs } from './constants';
