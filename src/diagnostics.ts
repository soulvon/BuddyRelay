/** 故障诊断与反馈中枢：侧栏 toast 与原生通知共用同一份诊断文本。 */
import * as os from 'os';
import * as vscode from 'vscode';
import { getCurrentVersion } from './updater';
import { getProxyDiagnosticSummary } from './httpClient';
import { t } from './i18n';

const ISSUE_URL_SAFE_LIMIT = 6000;
const ISSUE_BASE = 'https://github.com/soulvon/BuddyRelay/issues/new';

const stripHome = (text: string): string => { const home = os.homedir(); return home ? text.split(home).join('~') : text; };

export function buildDiagnostic(title: string, detail?: string): string {
  const lines = [
    `## ${title}`, '',
    `- BuddyRelay: ${getCurrentVersion()}`,
    `- CodeBuddy: ${vscode.version} (${vscode.env.appName})`,
    `- 系统: ${os.type()} ${os.release()} ${os.arch()}`,
    `- Electron: ${process.versions.electron || '-'}`,
    `- Node: ${process.versions.node}`,
    `- 网络代理: ${getProxyDiagnosticSummary()}`
  ];
  const body = detail?.trim() || '';
  if (body) lines.push('', '### 详情', '```', stripHome(body), '```');
  return lines.join('\n');
}

export function buildIssueUrl(text: string): string {
  const rawLines = text.split('\n');
  const title = (rawLines.find((l) => l.startsWith('## ')) || '## BuddyRelay 问题反馈').replace(/^##\s*/, '').trim().slice(0, 120);
  let body = rawLines
    .filter((l, idx) => !(idx === 0 && l.startsWith('## ')))
    .map((l) => { const m = l.match(/^#{1,6}\s+(.+)$/); return m ? `**${m[1].trim()}**` : l; })
    .join('\n').trim();
  while (encodeURIComponent(body).length > ISSUE_URL_SAFE_LIMIT) body = `${body.slice(0, Math.floor(body.length * 0.6))}\n…(内容过长已截断)`;
  return `${ISSUE_BASE}?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
}

export async function copyDiagnostic(text: string): Promise<boolean> {
  try { await vscode.env.clipboard.writeText(text); return true; }
  catch (err: any) { vscode.window.showErrorMessage(t('err.copyFailed', err?.message || String(err))); return false; }
}

export async function openIssueReport(text: string): Promise<boolean> {
  try {
    if (await vscode.env.openExternal(vscode.Uri.parse(buildIssueUrl(text)))) return true;
    vscode.window.showWarningMessage(t('err.reportUnavailable'));
    return false;
  } catch (err: any) { vscode.window.showErrorMessage(t('err.reportFailed', err?.message || String(err))); return false; }
}

export async function showFailureWithActions(message: string, detail?: string): Promise<void> {
  const diagnostic = buildDiagnostic(message, detail);
  const [copyLabel, reportLabel] = [t('err.copyDetail'), t('err.reportIssue')];
  const choice = await vscode.window.showErrorMessage(message, copyLabel, reportLabel);
  if (choice === copyLabel) await copyDiagnostic(diagnostic);
  else if (choice === reportLabel) await openIssueReport(diagnostic);
}
