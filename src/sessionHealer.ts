/**
 * 会话母体自愈中枢
 * 铁律：母体不硬编码、备份目录永不删除、建链前强校验母体真实非空。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as constants from './constants';
import { atomicWriteJsonSync, readJsonFileSafe } from './atomicFile';

const { PATHS } = constants;

export interface UidDirInfo {
  uid: string; innerPath: string; exists: boolean; isLink: boolean;
  itemCount: number; hasHistory: boolean; backups: string[];
}
export interface HealResult {
  healed: boolean; masterUid: string | null; restoredFrom: string | null;
  repairedLinks: number; warnings: string[]; message: string; error?: string;
}

/** 递归复制目录；已存在文件不覆盖，返回跳过数 */
export function copyDirMerge(src: string, dest: string): number {
  let skipped = 0;
  const stack: Array<{ from: string; to: string }> = [{ from: src, to: dest }];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (!fs.existsSync(cur.to)) fs.mkdirSync(cur.to, { recursive: true });
    for (const entry of fs.readdirSync(cur.from, { withFileTypes: true })) {
      const fromPath = path.join(cur.from, entry.name);
      const toPath = path.join(cur.to, entry.name);
      if (entry.isDirectory()) stack.push({ from: fromPath, to: toPath });
      else if (entry.isSymbolicLink()) continue;
      else if (fs.existsSync(toPath)) skipped++;
      else fs.copyFileSync(fromPath, toPath);
    }
  }
  return skipped;
}

const isEmptyDir = (dir: string): boolean => { try { return fs.readdirSync(dir).length === 0; } catch { return true; } };
const removeLink = (linkPath: string): void => { try { fs.unlinkSync(linkPath); } catch { fs.rmdirSync(linkPath); } };
const linkType = (): 'junction' | 'dir' => (process.platform === 'win32' ? 'junction' : 'dir');

export const normalizeLinkTarget = (target: string): string => target.replace(/^\\{1,2}\?\?\\|^\\{1,2}\?\\/i, '').toLowerCase();

export class SessionHealer {
  private readonly root: string;
  private readonly masterFile: string;
  private readonly logFile: string;

  constructor(options?: { dataRoot?: string; masterFile?: string; logFile?: string }) {
    this.root = options?.dataRoot || PATHS.EXTENSION_DATA_DIR;
    this.masterFile = options?.masterFile || PATHS.SESSION_MASTER_FILE;
    this.logFile = options?.logFile || PATHS.SESSION_HEAL_LOG;
  }

  public readRegisteredMaster(): string | null {
    const res = readJsonFileSafe<{ masterUid?: unknown }>(this.masterFile);
    return res.status === 'ok' ? (String(res.data?.masterUid || '').trim() || null) : null;
  }

  public registerMaster(uid: string): void {
    atomicWriteJsonSync(this.masterFile, { masterUid: uid, updatedAt: Date.now() }, 2);
  }

  public readCurrentUid(): string | null {
    const candidates = [PATHS.CODEBUDDY_STORAGE_JSON];
    try {
      const hostDirs: unknown = typeof (constants as any).resolveHostDataDirs === 'function' ? (constants as any).resolveHostDataDirs() : null;
      if (Array.isArray(hostDirs)) {
        for (const dir of hostDirs) if (typeof dir === 'string' && dir.trim()) candidates.push(path.join(dir, 'User', 'globalStorage', 'storage.json'));
      }
    } catch { /* ignore */ }

    const seen = new Set<string>();
    for (const storageFile of candidates) {
      const norm = path.resolve(storageFile);
      if (seen.has(norm)) continue;
      seen.add(norm);
      const res = readJsonFileSafe<Record<string, unknown>>(storageFile);
      if (res.status === 'ok') {
        const uid = String(res.data?.['genie.userId'] || '').trim();
        if (uid) return uid;
      }
    }
    return null;
  }

  public scan(): UidDirInfo[] {
    let uids: string[] = [];
    try { uids = fs.readdirSync(this.root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); }
    catch { return []; }

    return uids.map((uid) => {
      const parent = path.join(this.root, uid, 'CodeBuddyIDE');
      const inner = path.join(parent, uid);
      const info: UidDirInfo = { uid, innerPath: inner, exists: false, isLink: false, itemCount: 0, hasHistory: false, backups: [] };
      try {
        const lstat = fs.lstatSync(inner);
        info.exists = true;
        info.isLink = lstat.isSymbolicLink();
        if (!info.isLink) {
          const entries = fs.readdirSync(inner);
          info.itemCount = entries.length;
          info.hasHistory = entries.includes('history');
        }
      } catch { /* inner 不存在 */ }
      try {
        const bakPrefix = `${uid}.bak_`;
        info.backups = fs.readdirSync(parent)
          .filter((name) => name.startsWith(bakPrefix) && /^\d+$/.test(name.slice(bakPrefix.length)))
          .map((name) => path.join(parent, name))
          .filter((p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } });
      } catch { /* parent 不存在 */ }
      return info;
    });
  }

  private isUsableMaster(info: UidDirInfo | undefined): boolean {
    return Boolean(info && info.exists && !info.isLink && (info.itemCount > 0 || info.hasHistory));
  }

  public pickMaster(infos: UidDirInfo[]): string | null {
    for (const candidateUid of [this.readRegisteredMaster(), this.readCurrentUid()]) {
      if (candidateUid && this.isUsableMaster(infos.find((i) => i.uid === candidateUid))) return candidateUid;
    }
    const sorted = infos.filter((i) => this.isUsableMaster(i)).sort((a, b) => b.itemCount - a.itemCount);
    return sorted[0]?.uid || null;
  }

  private pickRichestBackup(infos: UidDirInfo[]): { uid: string; backup: string; count: number } | null {
    let best: { uid: string; backup: string; count: number } | null = null;
    for (const info of infos) {
      for (const backup of info.backups) {
        try {
          const count = fs.readdirSync(backup).length;
          if (count > 0 && (!best || count > best.count)) best = { uid: info.uid, backup, count };
        } catch { /* ignore */ }
      }
    }
    return best;
  }

  private appendLog(line: string): void {
    try {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
      fs.appendFileSync(this.logFile, `${new Date().toISOString()} ${line}\n`, 'utf8');
    } catch { /* ignore */ }
  }

  private repairUidLink(info: UidDirInfo, masterPath: string, warnings: string[]): boolean {
    const { uid, innerPath } = info;
    if (info.isLink) {
      let target = '';
      try { target = fs.readlinkSync(innerPath); } catch { target = ''; }
      if (target && normalizeLinkTarget(path.resolve(path.dirname(innerPath), target)) === normalizeLinkTarget(path.resolve(masterPath))) return false;
      try {
        removeLink(innerPath);
        fs.symlinkSync(masterPath, innerPath, linkType());
        this.appendLog(`repaired link ${innerPath} -> ${masterPath}`);
        return true;
      } catch (err: any) { warnings.push(`修复链接失败 ${innerPath}: ${err.message}`); return false; }
    }

    if (info.exists && info.itemCount > 0) {
      try {
        const skipped = copyDirMerge(innerPath, masterPath);
        this.appendLog(`merged uid dir ${innerPath} -> ${masterPath} (skipped=${skipped})`);
        if (skipped > 0) warnings.push(`${uid} 目录有 ${skipped} 个同名文件未覆盖，已保留原目录备份`);
      } catch (err: any) { warnings.push(`合并 ${uid} 失败，保留原目录未建链: ${err.message}`); return false; }
      try { this.backupDir(innerPath); }
      catch (err: any) { warnings.push(`备份 ${uid} 目录失败，未建链: ${err.message}`); return false; }
    } else if (info.exists) {
      try { fs.rmdirSync(innerPath); }
      catch (err: any) { warnings.push(`清理空目录失败 ${innerPath}: ${err.message}`); return false; }
    }

    try {
      fs.mkdirSync(path.dirname(innerPath), { recursive: true });
      fs.symlinkSync(masterPath, innerPath, linkType());
      this.appendLog(`linked ${innerPath} -> ${masterPath}`);
      return true;
    } catch (err: any) { warnings.push(`建链接失败 ${innerPath}: ${err.message}`); return false; }
  }

  public heal(): HealResult {
    const warnings: string[] = [];
    let repairedLinks = 0;
    let restoredFrom: string | null = null;
    let healed = false;
    const mk = (masterUid: string | null, message: string, error?: string): HealResult =>
      ({ healed, masterUid, restoredFrom, repairedLinks, warnings, message, ...(error ? { error } : {}) });

    let infos = this.scan();
    if (infos.length === 0) return mk(null, '未发现本机会话数据目录，跳过自愈', 'NO_DATA_ROOT');

    let masterUid = this.pickMaster(infos);
    if (!masterUid) {
      const richest = this.pickRichestBackup(infos);
      if (!richest) return mk(null, '本机无可用会话数据，无需自愈', 'NO_USABLE_DATA');
      const target = infos.find((i) => i.uid === richest.uid)!.innerPath;
      try {
        let targetLstat: fs.Stats | null = null;
        try { targetLstat = fs.lstatSync(target); } catch { targetLstat = null; }
        if (targetLstat) {
          if (targetLstat.isSymbolicLink() || isEmptyDir(target)) removeLink(target);
          else warnings.push(`目标路径已有非空目录，未覆盖: ${target}`);
        }
        fs.renameSync(richest.backup, target);
        masterUid = richest.uid;
        restoredFrom = richest.backup;
        healed = true;
        this.appendLog(`restored backup ${richest.backup} -> ${target}`);
      } catch (err: any) {
        restoredFrom = richest.backup;
        return mk(null, `备份复原失败: ${err.message}`, 'RESTORE_FAILED');
      }
      infos = this.scan();
    }

    const masterInfo = infos.find((i) => i.uid === masterUid);
    if (!masterInfo) return mk(masterUid, '母体目录定位失败', 'MASTER_NOT_FOUND');
    const masterPath = masterInfo.innerPath;

    if (isEmptyDir(masterPath)) {
      const richest = this.pickRichestBackup(infos);
      if (richest) {
        try {
          const skipped = copyDirMerge(richest.backup, masterPath);
          restoredFrom = richest.backup;
          healed = true;
          this.appendLog(`merged backup ${richest.backup} -> ${masterPath} (skipped=${skipped})`);
          if (skipped > 0) warnings.push(`合并时跳过 ${skipped} 个已存在文件`);
        } catch (err: any) { warnings.push(`备份合并失败: ${err.message}`); }
      }
    }

    for (const info of infos) {
      if (info.uid !== masterUid && this.repairUidLink(info, masterPath, warnings)) { repairedLinks++; healed = true; }
    }
    if (masterUid && this.readRegisteredMaster() !== masterUid) {
      try { this.registerMaster(masterUid); this.appendLog(`registered master uid=${masterUid}`); }
      catch (err: any) { warnings.push(`登记母体失败: ${err.message}`); }
    }
    return mk(masterUid, healed ? `会话数据已自愈（母体 ${masterUid}，修复链接 ${repairedLinks} 个）` : `会话数据正常（母体 ${masterUid}）`);
  }

  public resolveMasterForSwitch(): { masterUid: string; masterPath: string } | null {
    const infos = this.scan();
    const masterUid = this.pickMaster(infos);
    const info = masterUid ? infos.find((i) => i.uid === masterUid) : undefined;
    return masterUid && this.isUsableMaster(info) ? { masterUid, masterPath: info!.innerPath } : null;
  }

  public adoptIntoMaster(innerPath: string, masterPath: string): void {
    this.appendLog(`adopt ${innerPath} -> ${masterPath} (skipped=${copyDirMerge(innerPath, masterPath)})`);
  }

  public backupDir(innerPath: string): string {
    const backup = `${innerPath}.bak_${Date.now()}`;
    fs.renameSync(innerPath, backup);
    this.appendLog(`renamed ${innerPath} -> ${backup}`);
    return backup;
  }

  public log(line: string): void { this.appendLog(line); }
}
