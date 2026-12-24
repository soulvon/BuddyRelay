import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/**
 * BuddyRelay 核心常量定义
 * 包含官方接口地址、Patch v5 锚点特征串、本地数据与指令文件路径
 */

// ============================================================================
// 1. 接口地址与网络端点
// ============================================================================

export const API_ENDPOINTS = {
  // 基础服务器地址
  CODEBUDDY_CN_BASE: 'https://www.codebuddy.cn',
  CODEBUDDY_AI_BASE: 'https://www.codebuddy.ai',
  COPILOT_TENCENT_BASE: 'https://copilot.tencent.com',

  // OAuth 认证链路 (对齐 official ide-native-auth)
  OAUTH_STATE: '/v2/plugin/auth/state',
  OAUTH_TOKEN: '/v2/plugin/auth/token',
  OAUTH_REFRESH: '/v2/plugin/auth/token/refresh',
  OAUTH_ACCOUNT: '/v2/plugin/login/account',
  OAUTH_ACCOUNTS: '/v2/plugin/accounts',

  // 签到与活动链路 (对齐 Cockpit Tools / Buddy加油站)
  CHECKIN_ACTIVITY_STATUS: '/v2/billing/meter/checkin-activity-status',
  CHECKIN_STATUS_LEGACY: '/v2/billing/meter/checkin-status',
  DAILY_CHECKIN: '/v2/billing/meter/daily-checkin',

  // 计量与用量信息
  PAYMENT_TYPE: '/v2/billing/meter/get-payment-type',
  USER_RESOURCE_SUMMARY: '/billing/meter/get-user-resource-summary',
  USER_RESOURCE: '/v2/billing/meter/get-user-resource',
  ENTERPRISE_USER_USAGE: '/v2/billing/meter/get-enterprise-user-usage',
  USAGE_STATUS: '/v2/billing/meter/usage-status',
  // CodeBuddy 5.0.0 免费模型额度进度查询
  CHAT_RATE_LIMIT_PROGRESS: '/v2/chat/rate-limit/progress'
} as const;

/**
 * 根据域名或版本标识返回对应的 CodeBuddy 业务接口基础地址（计费 / 签到 / 额度）
 */
export function getCodeBuddyBaseUrl(domainOrEdition?: string): string {
  const v = (domainOrEdition || '').trim().toLowerCase();
  if (
    v === 'intl' ||
    v.includes('codebuddy.ai') ||
    v.includes('workbuddy.ai')
  ) {
    return API_ENDPOINTS.CODEBUDDY_AI_BASE;
  }
  return API_ENDPOINTS.CODEBUDDY_CN_BASE;
}

/**
 * 根据域名或版本标识返回对应的 CodeBuddy 认证接口基础地址（OAuth 登录 / 刷新 / 账号列表）
 * 对齐 CodeBuddy CN 5.1.0 extensions/genie/product.json（endpoint = https://copilot.tencent.com）
 */
export function getCodeBuddyAuthBaseUrl(domainOrEdition?: string): string {
  const v = (domainOrEdition || '').trim().toLowerCase();
  if (
    v === 'intl' ||
    v.includes('codebuddy.ai') ||
    v.includes('workbuddy.ai')
  ) {
    return API_ENDPOINTS.CODEBUDDY_AI_BASE;
  }
  if (v.includes('workbuddy.cn')) {
    return 'https://www.workbuddy.cn';
  }
  return API_ENDPOINTS.COPILOT_TENCENT_BASE;
}

// 默认请求头
export const DEFAULT_HEADERS = {
  USER_AGENT: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  NO_AUTH_HEADERS: {
    'X-No-Authorization': 'true',
    'X-No-User-Id': 'true',
    'X-No-Enterprise-Id': 'true',
    'X-No-Department-Info': 'true'
  }
} as const;

// ============================================================================
// 2. 本地数据与物理指令文件路径
// ============================================================================

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';

const USER_PROFILE = process.env.USERPROFILE || process.env.HOME || os.homedir();

function resolveAppDataDir(): string {
  if (isWin) {
    return process.env.APPDATA || path.join(USER_PROFILE, 'AppData', 'Roaming');
  }
  if (isMac) {
    return path.join(os.homedir(), 'Library', 'Application Support');
  }
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
}

function resolveLocalAppDataDir(): string {
  if (isWin) {
    return process.env.LOCALAPPDATA || path.join(USER_PROFILE, 'AppData', 'Local');
  }
  if (isMac) {
    return path.join(os.homedir(), 'Library', 'Application Support');
  }
  return process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
}

function resolveCandidateMainJsPaths(): string[] {
  const localApp = resolveLocalAppDataDir();
  const list: string[] = [];
  if (isWin) {
    list.push(
      path.join(localApp, 'Programs', 'CodeBuddy CN', 'resources', 'app', 'out', 'main.js'),
      'C:\\Program Files\\CodeBuddy CN\\resources\\app\\out\\main.js',
      'D:\\Program Files\\CodeBuddy CN\\resources\\app\\out\\main.js',
      'D:\\Program\\CodeBuddy CN\\resources\\app\\out\\main.js',
      // 国际版 CodeBuddy (codebuddy.ai) 安装目录不含 CN 后缀
      path.join(localApp, 'Programs', 'CodeBuddy', 'resources', 'app', 'out', 'main.js'),
      'C:\\Program Files\\CodeBuddy\\resources\\app\\out\\main.js',
      'D:\\Program Files\\CodeBuddy\\resources\\app\\out\\main.js',
      // 作者本机自定义安装目录放最后：别人机器若恰好有同名目录，不应抢在标准路径前
      'E:\\Program\\CodeBuddy CN\\resources\\app\\out\\main.js'
    );
  } else if (isMac) {
    list.push(
      '/Applications/CodeBuddy CN.app/Contents/Resources/app/out/main.js',
      '/Applications/CodeBuddy.app/Contents/Resources/app/out/main.js',
      '/Applications/WorkBuddy.app/Contents/Resources/app/out/main.js',
      path.join(os.homedir(), 'Applications', 'CodeBuddy CN.app', 'Contents', 'Resources', 'app', 'out', 'main.js')
    );
  } else {
    list.push(
      '/usr/share/codebuddy-cn/resources/app/out/main.js',
      '/opt/codebuddy-cn/resources/app/out/main.js',
      '/usr/share/workbuddy/resources/app/out/main.js',
      '/opt/workbuddy/resources/app/out/main.js',
      // 国际版 CodeBuddy
      '/usr/share/codebuddy/resources/app/out/main.js',
      '/opt/codebuddy/resources/app/out/main.js'
    );
  }
  return list;
}

const APPDATA = resolveAppDataDir();
const LOCALAPPDATA = resolveLocalAppDataDir();

function readVscodeAppName(): string {
  try {
    const vs = require('vscode');
    return String(vs?.env?.appName || '').trim();
  } catch {
    return '';
  }
}

/**
 * 返回去重后的潜在宿主数据目录数组，兼容国内版 'CodeBuddy CN' 与国际版 'CodeBuddy'
 */
export function resolveHostDataDirs(): string[] {
  const appData = resolveAppDataDir();
  const appName = readVscodeAppName().toLowerCase();
  const cnDir = path.join(appData, 'CodeBuddy CN');
  const intlDir = path.join(appData, 'CodeBuddy');
  const workDir = path.join(appData, 'WorkBuddy');

  let ordered: string[];
  if (appName.includes('workbuddy')) {
    ordered = [workDir, cnDir, intlDir];
  } else if (appName.includes('codebuddy') && !appName.includes('cn')) {
    ordered = [intlDir, cnDir];
  } else {
    ordered = [cnDir, intlDir];
  }
  return Array.from(new Set(ordered));
}

function resolveExistingHostSubpath(...segments: string[]): string {
  const dirs = resolveHostDataDirs();
  for (const dir of dirs) {
    const candidate = path.join(dir, ...segments);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.join(dirs[0] || path.join(APPDATA, 'CodeBuddy CN'), ...segments);
}

// 保持普通可变对象（测试会在运行期动态覆盖 PATHS.BYOK_SWITCH_FILE 等属性，禁止冻结）
export const PATHS = {
  // Cockpit Tools 凭据存储规范
  COCKPIT_DIR: path.join(USER_PROFILE, '.antigravity_cockpit'),
  COCKPIT_KEY_FILE: path.join(USER_PROFILE, '.antigravity_cockpit', 'secure-account-storage.key'),
  COCKPIT_ACCOUNTS_DIR: path.join(USER_PROFILE, '.antigravity_cockpit', 'codebuddy_cn_accounts'),
  COCKPIT_INDEX_FILE: path.join(USER_PROFILE, '.antigravity_cockpit', 'codebuddy_cn_accounts.json'),

  // CodeBuddy CN 宿主指令与配置
  CODEBUDDY_APPDATA_DIR: path.join(APPDATA, 'CodeBuddy CN'),
  BYOK_SWITCH_FILE: path.join(APPDATA, 'CodeBuddy CN', 'byok-switch.json'),
  BYOK_SWITCH_RESULT_FILE: path.join(APPDATA, 'CodeBuddy CN', 'byok-switch-result.json'),
  BYOK_TOKEN_SYNC_FILE: path.join(APPDATA, 'CodeBuddy CN', 'byok-token-sync.json'),
  CODEBUDDY_SESSIONS_DB: path.join(APPDATA, 'CodeBuddy CN', 'codebuddy-sessions.vscdb'),
  CODEBUDDY_STORAGE_JSON: resolveExistingHostSubpath('User', 'globalStorage', 'storage.json'),
  HOST_LOGS_DIR: resolveExistingHostSubpath('logs'),
  SHARED_AUTH_DIR: path.join(LOCALAPPDATA, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),

  // BuddyRelay 跨窗口共享中枢 (号池 / 账号锁，与宿主指令同区天然多窗口共享)
  RELAY_DIR: path.join(APPDATA, 'CodeBuddy CN', 'buddy-relay'),
  POOL_FILE: path.join(APPDATA, 'CodeBuddy CN', 'buddy-relay', 'pool.json'),
  LOCK_FILE: path.join(APPDATA, 'CodeBuddy CN', 'buddy-relay', 'account-locks.json'),
  COOLDOWN_EVENTS_FILE: path.join(APPDATA, 'CodeBuddy CN', 'buddy-relay', 'cooldown-events.json'),
  TOKEN_LEDGER_FILE: path.join(APPDATA, 'CodeBuddy CN', 'buddy-relay', 'token-ledger-v1.json'),

  // 会话物理存储与软链接联结点 (跨账号会话穿透)
  EXTENSION_DATA_DIR: path.join(LOCALAPPDATA, 'CodeBuddyExtension', 'Data'),
  // 历史遗留：曾把母体硬编码成作者本人 uid，在用户机器上会指向空目录并换走真实会话目录
  // （2026-11-03 事故）。现仅用于识别/迁移旧版建的错误链接，不再作为建链目标。
  LEGACY_MASTER_SESSION_UID: '69719899-bf05-4822-9e20-d4e7437a2edd',
  // 母体登记与自愈日志（随号池同区，天然多窗口共享）
  SESSION_MASTER_FILE: path.join(APPDATA, 'CodeBuddy CN', 'buddy-relay', 'session-master.json'),
  SESSION_HEAL_LOG: path.join(APPDATA, 'CodeBuddy CN', 'buddy-relay', 'session-heal.log'),

  // 跨平台 CodeBuddy main.js 候选路径
  CANDIDATE_MAIN_JS_PATHS: resolveCandidateMainJsPaths()
};

// ============================================================================
// 3. Patch v5 锚点与补丁特征码 (热切中枢自愈引擎核心 · v5 新增切换回执闭环)
// ============================================================================

export const PATCH_V5 = {
  VERSION: 'v5',
  PATCH_FLAG: '__byokApplySwitch',
  // v5 特征码：R2/R3/R4/R5/R6/R7 结构差异用于强制自愈升级（旧 marker 补丁视为未打，重打最新结构）
  // R6 (2026-11-23)：切号同步 genie.enterpriseId 租户状态，且同 UID 跨企业切号不跳过
  // R7 (2026-11-27)：适配 CodeBuddy 5.0.0 (1.122.1) 异步 SQLite Catalog 会话迁移与 80KB 锚点窗口
  // R8 (2026-12-22)：5.x 同域同租户原地热换凭证（__byokIsInPlace 守卫 authorityEpoch/ReadPlane + 500ms 轮询 + 消除 catalog 竞态）
  // R9 (2026-12-22)：CN 域名别名归一（防首次切号误判跨域）+ SessionBusV2 热切窗口放行瞬态 principal mismatch
  // R10 (2026-12-22)：防吊销加固（doRefreshSession 双向令牌回推 + 休眠唤醒 5 分钟无意义强刷抑制 + SessionPresence 热切防抖）
  // R11 (2026-12-24)：Watcher PID 状态文件（消除 mtime 误判重启）+ WSL/远程 catalog conversation_runtime_sources 冲突自愈与日志
  // R12 (2026-12-24)：切号前主动把宿主内存中旧账号最新令牌回推至 byok-token-sync.json（preserve_before_switch 防丢 RT）+ 透传 refreshExpiresAt
  V5_MARKER: '/*__BYOK_V5_R12__*/',
  REVISION: 'V5_R12',

  // 锚点 1: 会话服务类构造函数注入全局会话实例
  // 类名随宿主构建漂移 (AM -> HM)，硬编码类名必失效；
  // 运行时以特征方法 GV_OLD 向前动态发现类定义头，SESSION_HOOK 为注入体
  SESSION_HOOK: 'globalThis.__cbSession=this;',

  // 锚点 2: 放开 getV2ReconcileData 隔离，防止切号后历史会话丢失
  // 可选步骤：宿主改动实现体时跳过（显式标注），由 __byokApplySwitch 的会话迁移兜底
  // （切换时全量改写会话 userId 为目标 uid，getSessions 过滤天然命中）
  GV_OLD: 'getV2ReconcileData(t){const e=t?.userId;return e?{enabled:!0,sessions:Array.from(this._sessions.values()).filter(s=>s.userId===e||!s.userId).sort((s,n)=>n.updatedAt-s.updatedAt)}:{enabled:!0,sessions:[]}}',
  GV_NEW: 'getV2ReconcileData(t){return{enabled:!0,sessions:Array.from(this._sessions.values()).filter(s=>!this._isClawSession(s)&&s.deletedAt===void 0).sort((s,n)=>n.updatedAt-s.updatedAt)}}',

  // 锚点 3: 放开 getSessions 隔离，保证全量会话常驻（同上，可选步骤）
  GS_OLD: 'getSessions(t){const e=t?.limit??100,i=t?.offset??0,s=t?.userId;if(!s)return this.logService.trace("[CodeBuddySession] Get sessions: no userId provided, returning empty list"),{sessions:[],total:0,hasMore:!1};const n=Array.from(this._sessions.values()).filter(l=>l.deletedAt===void 0&&(l.userId===s||!l.userId)&&!this._isClawSession(l)).sort((l,d)=>d.updatedAt-l.updatedAt),r=n.length,o=n.slice(i,i+e),a=i+e<r,c=n.filter(l=>!l.userId).length;return c>0&&this.logService.info(`[CodeBuddySession] Get sessions: found ${c} legacy sessions without userId, will be migrated on next update`),this.logService.trace(`[CodeBuddySession] Get sessions: userId=${s}, limit=${e}, offset=${i}, total=${r}, returned=${o.length}, hasMore=${a}`),{sessions:o,total:r,hasMore:a}}',
  GS_NEW: 'getSessions(t){const e=t?.limit??100,i=t?.offset??0,s=t?.userId;const n=Array.from(this._sessions.values()).filter(l=>l.deletedAt===void 0&&!this._isClawSession(l)).sort((l,d)=>d.updatedAt-l.updatedAt),r=n.length,o=n.slice(i,i+e),a=i+e<r;return{sessions:o,total:r,hasMore:a}}',

  // 锚点 4: watcher 挂载（healPatch 以语义签名正则 /async restoreSession\([^)]*\)\{/ 唯一匹配，
  // 在其前插入 WATCHER_METHODS——restoreSession 定义前即类体内方法边界，插入合法。
  // restoreSession 为宿主语义命名（非混淆产物），签名参数漂移由正则 [^)]* 免疫。

  // 锚点 5: watcher 启动（构造函数注入，healPatch 以 /constructor\([^)]*\)\{this\.instantiationService=/
  // 唯一匹配后在其后注入 this.startByokWatcher();）。
  // 不再依赖 restoreSession 时机：其前置 await ensureInitialized() 为网络初始化，
  // 挂起或拒绝时 watcher 永不启动（2026-11-02 事故实证）。构造函数实例化必然执行。
  // __byokStarted 防重入；构造首句时 logService 未赋值由 __byokLog 的 try/catch 保护。

  // 注入的完整 WATCHER_METHODS 源码块 (v5 R12: 跨平台目录 / 动态母体建链 / 企业租户同步 / 5.x 原地热换标记与CN域归一 / Catalog 冲突自愈迁移 / 切号前旧号令牌回收 / 宿主续期双向回推 / Watcher PID 活性状态 / 500ms 轮询 / 回执闭环)
  // 注意：此处 marker 必须与 V5_MARKER 一致，否则自愈判定永远认为"未打补丁"而反复重打
  WATCHER_METHODS:
    '/*__BYOK_V5_R12__*/' +
    '__byokLog(m){try{this.logService.info("[BYOK-SWITCH] "+m)}catch(_){}}' +
    '__byokDir(k){try{const pm=globalThis.__byokPath;if(!pm)return "";const h=process.env.HOME||process.env.USERPROFILE||"";const mac=process.platform==="darwin";const win=process.platform==="win32";if(k==="data"){if(mac)return pm.join(h,"Library","Application Support");if(!win)return process.env.XDG_CONFIG_HOME||pm.join(h,".config");return process.env.APPDATA||pm.join(h,"AppData","Roaming")}if(mac)return pm.join(h,"Library","Application Support");if(!win)return process.env.XDG_DATA_HOME||pm.join(h,".local","share");return process.env.LOCALAPPDATA||pm.join(h,"AppData","Local")}catch(e){return ""}}' +
    '__byokWriteTokenSync(s){try{const fs=globalThis.__byokFs,pm=globalThis.__byokPath;if(!fs||!pm||!s||!s.account||!s.auth)return;const uid=String(s.account.uid||s.account.id||"").trim();const at=String(s.auth.accessToken||s.token||"").trim();const rt=String(s.auth.refreshToken||s.refreshToken||"").trim();if(!uid||(!at&&!rt))return;const d=this.__byokDir("data");if(!d)return;const f=pm.join(d,"CodeBuddy CN","byok-token-sync.json");const t=f+".tmp_"+Date.now()+"_"+Math.random().toString(36).slice(2,6);const p={uid,enterpriseId:String(s.account.enterpriseId||"").trim(),accessToken:at,refreshToken:rt,expiresAt:Number(s.auth.expiresAt||s.expiresAt||0),refreshExpiresAt:Number(s.auth.refreshExpiresAt||0),refreshExpiresIn:Number(s.auth.refreshExpiresIn||0),lastRefreshTime:Number(s.auth.lastRefreshTime||Date.now()),domain:String(s.auth.domain||s.domain||"copilot.tencent.com"),syncedAt:Date.now()};try{fs.writeFileSync(t,JSON.stringify(p),"utf8");fs.renameSync(t,f)}finally{try{if(fs.existsSync(t))fs.unlinkSync(t)}catch(_){}}}catch(_){}}' +
    '__byokReceipt(r){try{const fs=globalThis.__byokFs,pm=globalThis.__byokPath;if(!fs||!pm)return;const d=this.__byokDir("data");if(!d)return;const f=pm.join(d,"CodeBuddy CN","byok-switch-result.json");const t=f+".tmp_"+Date.now()+"_"+Math.random().toString(36).slice(2,6);try{fs.writeFileSync(t,JSON.stringify(r),"utf8");fs.renameSync(t,f)}finally{try{if(fs.existsSync(t))fs.unlinkSync(t)}catch(_){}}}catch(_){}}' +
    // 主进程绝不新建母体、绝不移走真实目录，且从 session-master.json 动态读取登记母体 UID。
    // 母体未登记/不存在/为空 → 安全跳过，把建链与合并交给扩展侧 SessionHealer。
    '__ensureJunction(targetUid){' +
    'try{' +
    'if(!/^[A-Za-z0-9_-]+$/.test(String(targetUid||"")))return;' +
    'const win=process.platform==="win32";' +
    'const la=this.__byokDir("ext");const da=this.__byokDir("data");if(!la||!da)return;' +
    'const fm=globalThis.__byokFs,pm=globalThis.__byokPath;' +
    'if(!fm||!pm)return;' +
    'let mu="";' +
    'try{const mf=pm.join(da,"CodeBuddy CN","buddy-relay","session-master.json");if(fm.existsSync(mf)){mu=String(JSON.parse(fm.readFileSync(mf,"utf8")).masterUid||"").trim()}}catch(_){}' +
    'if(!mu||!/^[A-Za-z0-9_-]+$/.test(mu)){this.__byokLog("skip link: master uid not registered");return}' +
    'const b=pm.join(la,"CodeBuddyExtension","Data");' +
    'const m=pm.join(b,mu,"CodeBuddyIDE",mu);' +
    'const tp=pm.join(b,targetUid,"CodeBuddyIDE");' +
    'const td=pm.join(tp,targetUid);' +
    'if(win?td.toLowerCase()===m.toLowerCase():td===m)return;' +
    'let usable=false;' +
    'try{usable=fm.statSync(m).isDirectory()&&fm.readdirSync(m).length>0}catch(_){usable=false}' +
    'if(!usable){this.__byokLog("skip link: master session dir missing or empty");return}' +
    'let isJ=false;' +
    'try{isJ=fm.lstatSync(td).isSymbolicLink()}catch(_){}' +
    'if(isJ)return;' +
    'if(fm.existsSync(td)){this.__byokLog("skip link: real dir exists, left for healer");return}' +
    'if(!fm.existsSync(tp))fm.mkdirSync(tp,{recursive:true});' +
    'fm.symlinkSync(m,td,win?"junction":"dir");' +
    'this.__byokLog("created session link: "+td+" -> "+m);' +
    '}catch(e){this.__byokLog("junc err "+e.message)}' +
    '}' +
    '__byokApplySwitch(s,ts){' +
    'const prev=this.currentSession;' +
    'const prevUid=prev&&prev.account?String(prev.account.uid||""):"";' +
    'const prevEnt=prev&&prev.account?String(prev.account.enterpriseId||""):"";' +
    'const nd=d=>{const x=String(d||"").trim().toLowerCase().replace(/^https?:\\/\\//,"").replace(/\\/.*$/,"");return!x||x==="www.codebuddy.cn"||x==="codebuddy.cn"||x==="copilot.tencent.com"?"__cn__":x};' +
    'const prevDom=nd(prev?((prev.auth&&prev.auth.domain)||prev.domain||""):"");' +
    'const nextUid=s.account.uid;' +
    'const nextEnt=String(s.account.enterpriseId||"");' +
    'if(prev&&prevUid&&(prevUid!==nextUid||prevEnt!==nextEnt))this.__byokWriteTokenSync(prev);' +
    'const nextDom=nd((s.auth&&s.auth.domain)||s.domain||"");' +
    'const sameScope=Boolean(prevUid&&nextUid&&prevEnt===nextEnt&&prevDom===nextDom);' +
    'globalThis.__byokInPlace=sameScope?{uid:nextUid,ent:nextEnt,dom:nextDom,until:Date.now()+15000}:null;' +
    'globalThis.__byokIsInPlace=function(sess){const ip=globalThis.__byokInPlace;return Boolean(ip&&Date.now()<=ip.until&&sess&&sess.account&&String(sess.account.uid||"")===ip.uid&&String(sess.account.enterpriseId||"")===ip.ent);};' +
    'let catalogRef=null,catalogChanged=0;' +
    'const done=()=>{' +
    'try{this.storageService.store("genie.userId",nextUid,-1,1);if(nextEnt)this.storageService.store("genie.enterpriseId",nextEnt,-1,1);else if(typeof this.storageService.remove==="function")this.storageService.remove("genie.enterpriseId",-1);const st=this.apiClient&&this.apiClient.stateService;if(st){if(typeof st.setItem==="function")st.setItem("genie.userId",nextUid);if(nextEnt&&typeof st.setItem==="function")st.setItem("genie.enterpriseId",nextEnt);else if(!nextEnt&&typeof st.removeItem==="function")st.removeItem("genie.enterpriseId")}}catch(_){}' +
    'this.__ensureJunction(nextUid);' +
    'this.currentSession=s;' +
    'this._onDidChangeSession.fire(s);' +
    'this.scheduleRefresh();' +
    'if(catalogRef&&catalogChanged>0&&typeof catalogRef.advanceVersion==="function"){Promise.resolve(catalogRef.advanceVersion()).catch(()=>{});}' +
    'try{' +
    'if(globalThis.__cbSession&&globalThis.__cbSession._sessions){' +
    'const cs=globalThis.__cbSession;' +
    'const ins=new Map();' +
    'for(const[cid,sess]of cs._sessions){' +
    'if(sess.userId!==nextUid){' +
    'sess.userId=nextUid;' +
    'sess.revision=cs.nextV2Revision();' +
    'ins.set(`session:${cid}`,JSON.stringify(sess));' +
    'cs.broadcastV2("upsert",sess,"byok-switch",sess.revision);' +
    '}' +
    '}' +
    'if(cs._db&&ins.size>0){' +
    'cs._db.updateItems({insert:ins});' +
    '}' +
    'this.__byokLog("migrated "+ins.size+" sessions to uid="+nextUid);' +
    '}' +
    '}catch(e){this.__byokLog("sess sync err "+e.message)}' +
    'this.__byokLog("switched to uid="+nextUid+(sameScope?" (inPlace)":""));' +
    '};' +
    'const migrateCatalog=async()=>{' +
    'try{' +
    'const cs=globalThis.__cbSession;' +
    'if(!cs||cs._sessions||typeof cs.catalog!=="function")return;' +
    'const cat=await cs.catalog();' +
    'if(!cat||typeof cat.withImmediateTransaction!=="function")return;' +
    'let changed=0,srcConflicts=0;' +
    'await cat.withImmediateTransaction(async tx=>{' +
    'const r1=await tx.run("UPDATE conversations SET user_id=? WHERE user_id!=?",[nextUid,nextUid]);' +
    'changed=Number(r1&&r1.changes||0);' +
    'try{' +
    'await tx.run("UPDATE OR IGNORE conversation_runtime_sources SET user_id=? WHERE user_id!=?",[nextUid,nextUid]);' +
    'const rc=await tx.run("DELETE FROM conversation_runtime_sources WHERE user_id!=? AND EXISTS (SELECT 1 FROM conversation_runtime_sources cur WHERE cur.user_id=? AND cur.authority=conversation_runtime_sources.authority AND cur.provider=conversation_runtime_sources.provider AND cur.runtime_session_id=conversation_runtime_sources.runtime_session_id)",[nextUid,nextUid]);' +
    'srcConflicts=Number(rc&&rc.changes||0);' +
    '}catch(_){}' +
    'try{await tx.run("UPDATE OR IGNORE catalog_applied_events SET user_id=? WHERE user_id!=?",[nextUid,nextUid])}catch(_){}' +
    '});' +
    'catalogRef=cat;catalogChanged=changed;' +
    'this.__byokLog("migrated "+changed+" catalog sessions to uid="+nextUid+(srcConflicts>0?" (deduped "+srcConflicts+" runtime_source conflicts)":""));' +
    '}catch(e){this.__byokLog("catalog sync err "+(e&&e.message||e))}' +
    '};' +
    'try{this.storeSession(s).then(()=>migrateCatalog().then(()=>{done();this.__byokReceipt({ok:!0,uid:s.account.uid,ts:ts})})).catch(e=>{this.__byokLog("store fail "+e.message);this.__byokReceipt({ok:!1,uid:s.account.uid,ts:ts,err:"store_fail: "+e.message})})}' +
    'catch(e){this.__byokLog("store err "+e.message);this.__byokReceipt({ok:!1,uid:s.account.uid,ts:ts,err:"store_err: "+e.message})}' +
    '}' +
    'startByokWatcher(){' +
    'if(this.__byokStarted)return;this.__byokStarted=1;' +
    'let fs=null,path=null;' +
    'const dgw=(m)=>{try{const d=this.__byokDir("data");if(d&&fs&&path)fs.appendFileSync(path.join(d,"CodeBuddy CN","byok-watcher.log"),Date.now()+" "+m+"\\n")}catch(_){}};' +
    '(async()=>{' +
    'try{' +
    'const fm=await import("fs"),pm=await import("path");' +
    'fs=fm.default||fm;path=pm.default||pm;' +
    'globalThis.__byokFs=fs;globalThis.__byokPath=path;' +
    'dgw("boot");' +
    'try{const sf=path.join(this.__byokDir("data"),"CodeBuddy CN","byok-watcher-state.json");const st=sf+".tmp_"+Date.now();fs.writeFileSync(st,JSON.stringify({pid:process.pid,marker:"V5_R12",startedAt:Date.now()}),"utf8");fs.renameSync(st,sf)}catch(_){}' +
    'const f=path.join(this.__byokDir("data"),"CodeBuddy CN","byok-switch.json");' +
    'dgw("watch "+f);' +
    'this.__byokLog("watcher on "+f);' +
    'setInterval(()=>{' +
    'fs.readFile(f,"utf8",(err,txt)=>{' +
    'if(err){if(err.code!=="ENOENT")dgw("readErr "+err.message);return;}' +
    'fs.unlink(f,()=>{});' +
    'dgw("cmd-in");' +
    'let cmd=null;' +
    'try{cmd=JSON.parse(txt)}catch(_){this.__byokLog("bad json");this.__byokReceipt({ok:!1,err:"bad_json",ts:0});return}' +
    'const s=cmd&&cmd.session;' +
    'if(!s||!s.account||!s.auth){this.__byokLog("bad cmd");this.__byokReceipt({ok:!1,err:"bad_cmd",ts:cmd?cmd.ts||0:0});return}' +
    'const cur=this.currentSession&&this.currentSession.account?this.currentSession.account.uid:null;' +
    'const curEnt=this.currentSession&&this.currentSession.account?String(this.currentSession.account.enterpriseId||""):"";' +
    'const curTok=this.currentSession&&this.currentSession.auth?String(this.currentSession.auth.accessToken||""):"";' +
    'const next=s.account.uid;' +
    'const nextEnt=String(s.account.enterpriseId||"");' +
    'const nextTok=String(s.auth.accessToken||"");' +
    'if(cur===next&&curEnt===nextEnt&&curTok===nextTok){this.__byokLog("same uid skip");this.__byokReceipt({ok:!0,skipped:!0,uid:next,ts:cmd.ts||0});return}' +
    'this.__byokApplySwitch(s,cmd.ts||0);' +
    '});' +
    '},500);' +
    '}catch(e){dgw("err "+e.message);this.__byokLog("watcher err "+e.message)}' +
    '})()' +
    '}'
} as const;
