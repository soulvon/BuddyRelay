import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { t } from './i18n';
import { httpJsonRequest, httpRequestRaw, downloadToFile } from './httpClient';

interface GitHubRelease {
  tag_name: string; name: string; body: string; html_url: string;
  assets: Array<{ name: string; browser_download_url: string; size: number }>;
}
interface UnifiedReleaseInfo {
  version: string; downloadUrl: string; releaseUrl: string; body: string;
  source: 'github-api' | 'open-vsx' | 'github-web';
}

const REPO_OWNER = 'soulvon';
const REPO_NAME = 'BuddyRelay';
const UA_HEADER = { 'User-Agent': 'BuddyRelay-Updater' };

let cachedVersion: string | null = null;
let isCheckingUpdate = false;
let isInstallingUpdate = false;

function getUpdateConfig(): { autoCheck: boolean; autoInstall: boolean } {
  const cfg = vscode.workspace.getConfiguration('buddyRelay.update');
  return { autoCheck: cfg.get('autoCheck', true), autoInstall: cfg.get('autoInstall', true) };
}

export function getCurrentVersion(): string {
  if (cachedVersion) return cachedVersion;
  try { cachedVersion = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version || '1.1.0'; }
  catch { cachedVersion = '1.1.0'; }
  return cachedVersion!;
}

const fetchGitHubApi = (url: string, token: string = '') =>
  httpJsonRequest<any>(url, {
    method: 'GET',
    headers: { ...UA_HEADER, Accept: 'application/vnd.github.v3+json', ...(token ? { Authorization: `token ${token}` } : {}) },
    timeout: 12000
  });

const downloadFile = (url: string, destPath: string, token: string = '', maxRedirects: number = 5) =>
  downloadToFile(url, destPath, {
    headers: { ...UA_HEADER, ...(token ? { Authorization: `token ${token}` } : {}) },
    timeout: 60000, maxRedirects
  });

/** SemVer 版本比较（支持预发布标签：1.4.0 > 1.4.0-beta.10 > 1.4.0-beta.2） */
export function compareVersions(a: string, b: string): number {
  const splitVer = (v: string) => {
    const clean = String(v || '').trim().replace(/^v/i, '').split('+')[0];
    const i = clean.indexOf('-');
    return { core: i >= 0 ? clean.slice(0, i) : clean, pre: i >= 0 ? clean.slice(i + 1) : '' };
  };
  const { core: coreA, pre: preA } = splitVer(a);
  const { core: coreB, pre: preB } = splitVer(b);
  const pa = coreA.split('.').map((s) => parseInt(s, 10) || 0);
  const pb = coreB.split('.').map((s) => parseInt(s, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  if (preA === preB) return 0;
  if (!preA) return 1;
  if (!preB) return -1;
  const segsA = preA.split('.');
  const segsB = preB.split('.');
  for (let i = 0; i < Math.max(segsA.length, segsB.length); i++) {
    if (i >= segsA.length) return -1;
    if (i >= segsB.length) return 1;
    const [sa, sb] = [segsA[i], segsB[i]];
    const [numA, numB] = [/^\d+$/.test(sa), /^\d+$/.test(sb)];
    if (numA && numB) { const d = Number(sa) - Number(sb); if (d !== 0) return d; }
    else if (numA !== numB) return numA ? -1 : 1;
    else if (sa !== sb) return sa < sb ? -1 : 1;
  }
  return 0;
}

export function formatChangelogSummary(rawBody: string, maxItems: number = 5): string {
  if (!rawBody || typeof rawBody !== 'string') return '';
  const items: string[] = [];
  for (const raw of rawBody.split('\n')) {
    const line = raw.trim();
    if (!line || line.toLowerCase().includes('full changelog')) continue;
    if (line.startsWith('- ') || line.startsWith('* ') || /^\d+\.\s/.test(line)) items.push(line);
    else if (line.startsWith('#')) {
      const title = line.replace(/^#+\s*/, '').trim();
      if (title && !title.toLowerCase().includes('changelog')) items.push(`【${title}】`);
    } else if (items.length < maxItems && line.length >= 4 && !line.startsWith('http')) items.push(`- ${line}`);
    if (items.length >= maxItems) break;
  }
  return items.slice(0, maxItems).join('\n');
}

export async function showFullChangelog(version: string, body: string, releaseUrl: string): Promise<void> {
  const content = [t('upd.changelogTitle', version), '', t('upd.changelogOfficial', releaseUrl), '', '---', '', body ? body.trim() : t('upd.noReleaseNotes'), '', '---', t('upd.changelogTip')].join('\n');
  try {
    const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content });
    await vscode.window.showTextDocument(doc, { preview: true });
  } catch (err: any) { vscode.window.showErrorMessage(t('upd.openChangelogFailed', err.message)); }
}

export async function downloadOnly(downloadUrl: string, version: string): Promise<void> {
  const tempDir = os.tmpdir();
  const vsixPath = path.join(tempDir, `buddy-relay-${version}.vsix`);
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('upd.downloading', version), cancellable: false }, () => downloadFile(downloadUrl, vsixPath));
  const openFolderLabel = t('upd.openFolder');
  if ((await vscode.window.showInformationMessage(t('upd.downloaded', version, vsixPath), openFolderLabel)) === openFolderLabel) {
    vscode.env.openExternal(vscode.Uri.file(tempDir));
  }
}

async function fetchOpenVsx(): Promise<UnifiedReleaseInfo> {
  const json = await httpJsonRequest<any>('https://open-vsx.org/api/soulvon/buddy-relay', { method: 'GET', headers: UA_HEADER, timeout: 12000 });
  const ver = String(json?.version || '').trim();
  const dl = json?.downloads?.universal || json?.files?.download || '';
  if (!ver || !dl) throw new Error('Open VSX missing version or download url');
  return { version: ver, downloadUrl: dl, releaseUrl: 'https://open-vsx.org/extension/soulvon/buddy-relay', body: json.description || '', source: 'open-vsx' };
}

async function fetchGitHubWebRedirect(): Promise<UnifiedReleaseInfo> {
  const res = await httpRequestRaw(`https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/latest`, {
    method: 'GET', headers: { ...UA_HEADER, Accept: 'text/html,application/xhtml+xml' }, timeout: 12000
  });
  if (res.statusCode < 200 || res.statusCode >= 400) throw new Error(`GitHub Web HTTP ${res.statusCode}`);
  const fromLoc = String(res.headers.location || '').match(/\/releases\/tag\/v?([^\/?#]+)/);
  const fromBody = res.body.match(/<link[^>]+rel="canonical"[^>]+href="[^"]*\/releases\/tag\/v?([^"\/?#]+)"/i) ||
    res.body.match(new RegExp(`/${REPO_OWNER}/${REPO_NAME}/releases/tag/v?([0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?)`));
  const ver = String(fromLoc?.[1] || fromBody?.[1] || '').trim();
  if (!ver) throw new Error('GitHub Web release tag not found');
  return {
    version: ver,
    downloadUrl: `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/download/v${ver}/buddy-relay-${ver}.vsix`,
    releaseUrl: `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/tag/v${ver}`,
    body: '', source: 'github-web'
  };
}

async function getLatestReleaseWithFallback(): Promise<UnifiedReleaseInfo> {
  const channelErrors: string[] = [];
  const briefErr = (err: unknown) =>
    (err instanceof Error ? err.message : String(err)).replace(/\{[\s\S]*\}/g, '').replace(/\s+/g, ' ').trim().slice(0, 100) || 'unknown error';

  const channels: Array<[string, () => Promise<UnifiedReleaseInfo>]> = [
    ['OpenVSX', fetchOpenVsx],
    ['GitHub Web', fetchGitHubWebRedirect],
    ['GitHub API', async () => {
      const release: GitHubRelease = await fetchGitHubApi(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`);
      const latestVersion = release.tag_name.replace(/^v/i, '');
      const vsixAsset = release.assets?.find((a) => a.name.endsWith('.vsix'));
      if (!vsixAsset) throw new Error(`no vsix asset in GitHub release ${latestVersion}`);
      return { version: latestVersion, downloadUrl: vsixAsset.browser_download_url, releaseUrl: release.html_url, body: release.body || '', source: 'github-api' };
    }]
  ];
  for (const [label, fn] of channels) {
    try { return await fn(); }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      channelErrors.push(`${label}: ${label === 'GitHub API' && /rate limit/i.test(msg) ? 'rate limited' : briefErr(err)}`);
    }
  }
  throw new Error(channelErrors.join(' | '));
}

function sanitizeErrMessage(msg: string): string {
  const raw = String(msg || '').trim();
  if (!raw) return 'Unknown network error';
  if (raw.includes('OpenVSX:') && raw.includes('GitHub Web:')) return raw.slice(0, 240);
  if (/rate limit/i.test(raw)) return 'GitHub rate limited (fallback channels all failed)';
  return raw.replace(/\{[\s\S]*\}/g, '').trim() || raw.slice(0, 120);
}

export async function checkForUpdates(silent: boolean = false): Promise<boolean> {
  if (isCheckingUpdate) return false;
  isCheckingUpdate = true;
  const config = getUpdateConfig();
  const currentVersion = getCurrentVersion();

  try {
    let release = await getLatestReleaseWithFallback();
    const latestVersion = release.version;
    if (compareVersions(latestVersion, currentVersion) <= 0) {
      if (!silent) vscode.window.showInformationMessage(t('upd.upToDate', currentVersion));
      return false;
    }
    if (!release.downloadUrl) {
      if (!silent) vscode.window.showWarningMessage(t('upd.noVsix', latestVersion));
      return false;
    }
    if (!release.body && release.source !== 'github-api') {
      try { const r: GitHubRelease = await fetchGitHubApi(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/tags/v${latestVersion}`); if (r.body) release.body = r.body; }
      catch { /* ignore */ }
    }
    if (config.autoInstall && silent) { await downloadAndInstall(release.downloadUrl, latestVersion, true); return true; }

    const summary = formatChangelogSummary(release.body);
    const message = t('upd.newVersionFound', latestVersion, currentVersion) + (summary ? '\n\n' + t('upd.whatsNew', summary) : '');
    const [installLabel, laterLabel, viewLogLabel, downloadLabel, openReleaseLabel] = [
      t('upd.installNow'), t('common.later'), t('upd.viewFullLog'), t('upd.downloadOnly'), t('upd.openRelease')
    ];
    const actions = config.autoInstall ? [installLabel, laterLabel] : [installLabel, viewLogLabel, downloadLabel, openReleaseLabel, laterLabel];
    const choice = await vscode.window.showInformationMessage(message, ...actions);

    if (choice === installLabel) await downloadAndInstall(release.downloadUrl, latestVersion);
    else if (choice === downloadLabel) await downloadOnly(release.downloadUrl, latestVersion);
    else if (choice === viewLogLabel) {
      await showFullChangelog(latestVersion, release.body, release.releaseUrl);
      const next = await vscode.window.showInformationMessage(t('upd.fullLogOpened', latestVersion), installLabel, downloadLabel, laterLabel);
      if (next === installLabel) await downloadAndInstall(release.downloadUrl, latestVersion);
      else if (next === downloadLabel) await downloadOnly(release.downloadUrl, latestVersion);
    } else if (choice === openReleaseLabel) vscode.env.openExternal(vscode.Uri.parse(release.releaseUrl));
    return true;
  } catch (err: any) {
    if (!silent) vscode.window.showErrorMessage(t('upd.checkFailed', sanitizeErrMessage(err.message)));
    return false;
  } finally { isCheckingUpdate = false; }
}

async function downloadAndInstall(downloadUrl: string, version: string, isSilentAuto: boolean = false): Promise<void> {
  if (isInstallingUpdate) return;
  isInstallingUpdate = true;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-relay-upd-'));
  const vsixPath = path.join(tempRoot, `buddy-relay-${version}.vsix`);
  try {
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('upd.downloadingSilent', version), cancellable: false }, () => downloadFile(downloadUrl, vsixPath));
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('upd.installing'), cancellable: false }, () => vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(vsixPath)));
    const reloadLabel = t('upd.reloadNow');
    if ((await vscode.window.showInformationMessage(isSilentAuto ? t('upd.autoInstalled', version) : t('upd.installed', version), reloadLabel, t('common.later'))) === reloadLabel) {
      vscode.commands.executeCommand('workbench.action.reloadWindow');
    }
  } finally {
    isInstallingUpdate = false;
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
