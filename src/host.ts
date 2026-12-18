import type { HostEdition } from './types';

export type { HostEdition } from './types';

/** 惰性安全加载 vscode 模块（纯 Node 离线测试或独立运行时返回 null） */
export function getVscodeSafe(): any | null {
  try { return require('vscode'); } catch { return null; }
}

/**
 * 宿主版本探测: "CodeBuddy CN" 与 WorkBuddy 为国内版, "CodeBuddy"(国际) 为国际版。
 * 无法判定时按国内处理 —— 功能降级只发生在"确认国际"分支, 不误伤主场景。
 */
export function detectHostEdition(): HostEdition {
  const name = String(getVscodeSafe()?.env?.appName || '').toLowerCase();
  if (!name || name.includes('workbuddy')) return 'cn';
  if (name.includes('codebuddy')) return name.includes('cn') ? 'cn' : 'intl';
  return 'cn';
}

export { isCnAccount } from './domain';
export { getCodeBuddyBaseUrl, resolveHostDataDirs } from './constants';
