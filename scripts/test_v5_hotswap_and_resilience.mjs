#!/usr/bin/env node
/**
 * CodeBuddy 5.x 原地热换凭证 + 切号前凭证保鲜 + 活跃轮次避让回归测试
 *
 * 覆盖：
 *  1. Phase 1 切号前 Token 预刷新（将过期自动续期落盘 / 服务端拒签 fail-closed 标 expired / 瞬态抖动不误杀）
 *  2. Phase 1 AutoSwitcher.probeAccount 遇 401 优先 refresh 自救，刷新失败才标 expired
 *  3. Phase 1 活跃 Turn 探测与避让（jsonl 尾行判别 / waitForTurnIdle / QuotaGuard 延后 / 被动 429 等待收敛）
 *  4. Phase 2 5.x 配套补丁运行时语义验证（同域个人号原地热切 vs 跨租户/跨域/登出严格隔离 + 锚点漂移优雅降级）
 *  5. Phase 2 受保护目录 companionCopies 单次提权打包 + 字节级防假成功验收
 *  6. Phase 2 本机真实 CodeBuddy 5.1.0 & WorkBuddy 5.13.2 文件隔离沙盒端到端补丁/语法/缓存/全量还原实测
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
let failed = 0;
const failures = [];

function check(title, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  PASS  ${title}`);
  } else {
    failed++;
    failures.push({ title, detail });
    console.log(`  FAIL  ${title}${detail ? ' — ' + detail : ''}`);
  }
}

const SAMPLE_CLEAN_MAIN_5X = [
  'var xx=0;',
  'HM=class{constructor(a){this.a=a;this._sessions=new Map();}',
  'getV2ReconcileData(t){const e=t?.userId;return e?{enabled:!0,sessions:Array.from(this._sessions.values()).filter(s=>s.userId===e||!s.userId).sort((s,n)=>n.updatedAt-s.updatedAt)}:{enabled:!0,sessions:[]}}',
  '};',
  'class AuthHost{',
  'constructor(e,i){this.instantiationService=e;this.logService=i;}',
  'async restoreSession(arg){return arg;}',
  'scheduleRefresh(e=0){}',
  '}',
  'function hook5x(r,v){let n=0,a=1,p="";r.onDidChangeSession(s=>{try{const b=fn1(fn2(s));b!==n&&(n=b,a++,this.currentNativeChatAuthorityEpoch=a);}catch{}});v.onDidChangeSession(e=>{const c=fn3(e);c!==p&&(p=c,this.logService.info("[ReadPlane] account changed; restarting local history workers"),this.conversationReadService?.resetLocalWorkers(),this.readPlaneRouter?.reset())});}'
].join('\n');

const SAMPLE_EXT_BINDING = `export function sameBinding(e,t){return e!==void 0&&e.accountId===t.accountId&&e.authMethodId===t.authMethodId&&e.credentialDomain===t.credentialDomain&&e.organizationId===t.organizationId&&e.idp===t.idp}`;

const SAMPLE_CODEBUDDY_AUTH = [
  'function v(s,t,e,i,n,a){return s?.id===i.id&&(s.authMethodId??null)===(i.authMethodId??null)&&(s.organization?.id??null)===(i.organization?.id??null)&&(t?.idp??null)===(n?.idp??null)&&e?.type===a.type&&(e.domain??null)===(a.domain??null)}',
  'export class AuthMgr {',
  '  constructor(st){ this.state = st; }',
  '  checkFence(t){',
  '    const o=this.state.snapshot.state!=="authenticated"||this.state.snapshot.account.id!==t.account.id||!v(this.state.snapshot.account,this.state.providerIdentity,this.state.credential,t.account,t.account.providerIdentity,t.credential);',
  '    return o;',
  '  }',
  '}'
].join('\n');

const SAMPLE_NATIVE_WORKER = [
  'function Vgr(t){return t&&t.account?{id:t.account.id,authMethodId:t.account.authMethodId,organizationId:t.account.organizationId,credentialDomain:t.credential?.domain}:null}',
  'function CHn(t){return JSON.stringify(Vgr(t)??{state:"unauthenticated"})}function AHn(t,e){return!!t&&!!e&&t.id===e.id&&t.authMethodId===e.authMethodId&&t.organizationId===e.organizationId&&t.credentialDomain===e.credentialDomain}',
  'function makeKey(r,cfg){return {account:{uid:r?.uid??"",enterpriseId:r?.enterpriseId??"",endpoint:cfg?.accountEndpoint??""},product:"cb"}}',
  'function Paa(e,t){return e.uid===t.uid&&e.enterpriseId===t.enterpriseId&&e.endpoint===t.endpoint}',
  'let rr={account:{uid:"uA",enterpriseId:""},auth:{domain:"www.codebuddy.cn"}},Sw=null,Vw="";',
  'function getCfg(){return rr._cfg;}',
  'const opts={currentEnterpriseId:()=>rr?.account.enterpriseId};',
  'function Uc(cwd){const t=getCfg(),e=`${cwd}\\n${t.storePath}\\n${t.mcpSchemaUrl}`;if(Sw&&Vw===e)return Sw;Sw={key:e};Vw=e;return Sw;}',
  'const notifyLog=[];function Tt(svc,m){notifyLog.push(svc+"."+m)}class Q6t{constructor(cb){this.cb=cb}observe(){this.cb()}}',
  'const gFi=new Q6t(()=>Tt("ChatViewService","notifyAccountChange",[],!0));',
  'function eB(e){return e.state!=="authenticated"?"":`${e.account.id}\\0${e.account.organization?.id??""}`}function pgr(e,t,r){if(t.state!=="authenticated")return{action:"wait",reason:"account_changed"};let i=t.account.organization?.id,n=typeof e.enterpriseId=="string"&&e.enterpriseId?e.enterpriseId:void 0;return n!==void 0?n===i?{action:"submit",enterpriseId:n}:i===void 0?r&&r.configuration===e&&r.account!==eB(t)?{action:"wait",reason:"account_changed"}:{action:"submit"}:{action:"wait",reason:"enterprise_mismatch"}:r&&r.configuration===e&&r.account!==eB(t)?{action:"wait",reason:"account_changed"}:i===void 0?{action:"submit"}:{action:"submit",enterpriseId:i}}',
  'function ac(){return "/mem"}const memCfg={sharedDataPath:()=>ac(),identity:()=>JSON.stringify(rr?.account??{state:"unauthenticated"})};',
  'const cuLog=[];const cuCtrl={last:void 0,accountChanged(v){if(this.last!==void 0&&v!==this.last)cuLog.push(v);this.last=v;}};const cuSubs=[];const HM={currentSessionSubject:{subscribe(fn){cuSubs.push(fn)}}};',
  'function startCu(){HM.currentSessionSubject.subscribe(t=>cuCtrl.accountChanged(t?.account.uid)),cuCtrl.accountChanged(rr?.account.uid);}'
].join('\n');

async function main() {
  console.log('=== 开始 BuddyRelay 5.x 热切与稳定化回归测试 ===\n');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddyrelay-v5-hotswap-'));
  const prevMasterEnv = process.env.BUDDYRELAY_MASTER_KEY_FILE;
  process.env.BUDDYRELAY_MASTER_KEY_FILE = path.join(tmpDir, 'master.key');

  try {
    const { AccountStore } = require(path.join(ROOT, 'out', 'accountStore.js'));
    const { SeamlessSwitcher, buildElevationArtifacts } = require(path.join(ROOT, 'out', 'seamlessSwitcher.js'));
    const { PatchEngine } = require(path.join(ROOT, 'out', 'patchEngine.js'));
    const { AutoSwitcher } = require(path.join(ROOT, 'out', 'autoSwitcher.js'));
    const { detectActiveTurn, waitForTurnIdle } = require(path.join(ROOT, 'out', 'turnActivityDetector.js'));
    const { CooldownLogWatcher } = require(path.join(ROOT, 'out', 'cooldownLogWatcher.js'));
    const {
      COMPANION_HOTSWAP_MARKER,
      resolveCompanionPaths,
      transformExternalProductBinding,
      transformCodebuddyAuth,
      transformNativeChatWorker,
      healCompanionPatches,
      restoreCompanionPatches
    } = require(path.join(ROOT, 'out', 'companionPatcher.js'));
    const { PATCH_V5, PATHS } = require(path.join(ROOT, 'out', 'constants.js'));

    // ── 1. Phase 1: 切号前 Token 预刷新与失效熔断 ──
    console.log('[测试 1/6] Phase 1 切号前凭证保鲜与失效熔断');
    const swDir = path.join(tmpDir, 'pre-refresh');
    fs.mkdirSync(swDir, { recursive: true });
    const fakeMain = path.join(swDir, 'main.js');
    const cmdFile = path.join(swDir, 'byok-switch.json');
    fs.writeFileSync(fakeMain, SAMPLE_CLEAN_MAIN_5X, 'utf8');

    const store1 = new AccountStore(undefined, path.join(swDir, 'pool.json'));
    await store1.upsertBatch([
      {
        id: 'acc-near', uid: 'uid-near', email: 'near@t.cn', nickname: 'NearExp',
        accessToken: 'old-near-tok', refreshToken: 'rt-near', tokenType: 'Bearer',
        expiresAt: Date.now() + 3 * 60_000, domain: 'www.codebuddy.cn',
        status: 'idle', createdAt: 1, lastUsed: 1
      },
      {
        id: 'acc-dead', uid: 'uid-dead', email: 'dead@t.cn', nickname: 'DeadAcc',
        accessToken: 'old-dead-tok', refreshToken: 'rt-dead', tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000, domain: 'www.codebuddy.cn',
        status: 'idle', createdAt: 1, lastUsed: 1
      },
      {
        id: 'acc-net', uid: 'uid-net', email: 'net@t.cn', nickname: 'NetFlake',
        accessToken: 'still-valid-tok', refreshToken: 'rt-net', tokenType: 'Bearer',
        expiresAt: Date.now() + 5 * 60_000, domain: 'www.codebuddy.cn',
        status: 'idle', createdAt: 1, lastUsed: 1
      }
    ]);

    let refreshCalls = 0;
    const mockOAuth = {
      refreshAccessToken: async (rt) => {
        refreshCalls++;
        if (rt === 'rt-near') {
          return { accessToken: 'fresh-tok-999', refreshToken: 'rt-near-2', tokenType: 'Bearer', expiresIn: 7200 };
        }
        if (rt === 'rt-dead') {
          const e = new Error('[OAuthService] refresh failed 401');
          e.code = 'OAUTH_REFRESH_REJECTED';
          e.httpStatus = 401;
          throw e;
        }
        throw new Error('ETIMEDOUT network hiccup');
      }
    };

    const sw1 = new SeamlessSwitcher({ mainJsPath: fakeMain, cmdPath: cmdFile, oauthService: mockOAuth });
    sw1.ensureJunction = () => ({ success: true, masterPath: '', targetPath: '', alreadyExisted: false, message: 'ok' });
    // 先把补丁打好，让后续切号不因 repatched 提前返回
    sw1.healPatch(fakeMain);
    sw1.waitForSwitchReceipt = async (_ts, _to, uid) => ({ verified: true, ok: true, skipped: false, legacyHost: false, message: `ok:${uid}` });

    const rNear = await sw1.switchAccount('acc-near', store1);
    const writtenNear = JSON.parse(fs.readFileSync(cmdFile, 'utf8'));
    check(
      '临近过期账号切号前自动刷新 Token，新 Token 落盘到 byok-switch.json 与 AccountStore',
      rNear.success && writtenNear.session?.token === 'fresh-tok-999' && store1.get('acc-near')?.accessToken === 'fresh-tok-999' && refreshCalls === 1,
      JSON.stringify({ ok: rNear.success, cmdTok: writtenNear.session?.token, storeTok: store1.get('acc-near')?.accessToken })
    );

    try { fs.unlinkSync(cmdFile); } catch {}
    const rDead = await sw1.switchAccount('acc-dead', store1);
    check(
      'Refresh Token 被服务端 401 拒签时 fail-closed 拦截切号（TOKEN_EXPIRED）、标 expired 且不写指令文件',
      !rDead.success && rDead.error === 'TOKEN_EXPIRED' && store1.get('acc-dead')?.status === 'expired' && !fs.existsSync(cmdFile),
      JSON.stringify({ ok: rDead.success, err: rDead.error, status: store1.get('acc-dead')?.status, cmdExists: fs.existsSync(cmdFile) })
    );

    const rNet = await sw1.switchAccount('acc-net', store1);
    const writtenNet = JSON.parse(fs.readFileSync(cmdFile, 'utf8'));
    check(
      '刷新接口瞬态网络抖动且原 accessToken 尚未硬过期时：不误标 expired，放行切号',
      rNet.success && writtenNet.session?.token === 'still-valid-tok' && store1.get('acc-net')?.status !== 'expired',
      JSON.stringify({ ok: rNet.success, status: store1.get('acc-net')?.status })
    );

    // 28 天长效 JWT 本地未过期（+24d），但服务端已吊销 (12153 refresh token revoked) -> 切号前前置探活拦截 + 防死号复活
    await store1.upsertBatch([
      {
        id: 'acc-28d-revoked', uid: 'uid-28d-rev', email: 'rev@t.cn', nickname: 'Revoked28d',
        accessToken: 'jwt-28d-dead', refreshToken: 'rt-12153-revoked', tokenType: 'Bearer',
        expiresAt: Date.now() + 24 * 86400_000, domain: 'www.codebuddy.cn',
        status: 'idle', createdAt: 1, lastUsed: 1
      },
      {
        id: 'acc-28d-heal', uid: 'uid-28d-heal', email: 'heal@t.cn', nickname: 'Heal28d',
        accessToken: 'jwt-28d-kicked', refreshToken: 'rt-28d-good', tokenType: 'Bearer',
        expiresAt: Date.now() + 24 * 86400_000, domain: 'www.codebuddy.cn',
        status: 'idle', createdAt: 1, lastUsed: 1
      }
    ]);
    sw1.setOAuthService({
      verifyAccessToken: async (tok) => (tok === 'jwt-28d-dead' || tok === 'jwt-28d-kicked') ? 'unauthorized' : 'valid',
      refreshAccessToken: async (rt) => {
        if (rt === 'rt-28d-good') return { accessToken: 'jwt-28d-healed', refreshToken: 'rt-28d-good2', tokenType: 'Bearer', expiresIn: 7200 };
        const e = new Error('12153: refresh token revoked');
        e.code = 'OAUTH_REFRESH_REJECTED';
        e.httpStatus = 401;
        e.apiCode = 12153;
        throw e;
      }
    });
    try { fs.unlinkSync(cmdFile); } catch {}
    const rRev28 = await sw1.switchAccount('acc-28d-revoked', store1);
    check(
      '本地 expiresAt 尚余 24 天但已被服务端吊销 (12153) 时：前置探活精准拦截切号（防 3004）并标 expired',
      !rRev28.success && rRev28.error === 'TOKEN_EXPIRED' && store1.get('acc-28d-revoked')?.status === 'expired' && !fs.existsSync(cmdFile),
      JSON.stringify({ ok: rRev28.success, err: rRev28.error, status: store1.get('acc-28d-revoked')?.status })
    );
    // 同一死 Token 再次 upsert（如同步标签或重复导入旧快照）绝不能因 expiresAt>now 假复活为 idle
    await store1.upsert({ ...store1.get('acc-28d-revoked'), status: 'idle', notes: 'meta-sync' });
    check(
      'AccountStore 防死号复活：expired 账号携带原失效 accessToken 再次 upsert 时保持 expired',
      store1.get('acc-28d-revoked')?.status === 'expired',
      `status=${store1.get('acc-28d-revoked')?.status}`
    );
    await store1.upsert({ ...store1.get('acc-28d-revoked'), accessToken: 'brand-new-reauth-jwt', status: 'idle' });
    check(
      'AccountStore 重新授权换新 accessToken 后正常从 expired 恢复为 idle',
      store1.get('acc-28d-revoked')?.status === 'idle',
      `status=${store1.get('acc-28d-revoked')?.status}`
    );
    const rHeal28 = await sw1.switchAccount('acc-28d-heal', store1);
    const writtenHeal28 = JSON.parse(fs.readFileSync(cmdFile, 'utf8'));
    check(
      '本地未过期但 accessToken 被服务端 401 踢下线、refreshToken 仍有效时：切号前自动续期换新并顺滑切入',
      rHeal28.success && writtenHeal28.session?.token === 'jwt-28d-healed' && store1.get('acc-28d-heal')?.accessToken === 'jwt-28d-healed',
      JSON.stringify({ ok: rHeal28.success, tok: writtenHeal28.session?.token })
    );
    store1.dispose();

    // ── 2. Phase 1: probeAccount 遇 401 自动 refresh 自救 ──
    console.log('\n[测试 2/6] Phase 1 probeAccount 遇 401 优先刷新自救');
    const server401 = http.createServer((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 401, msg: 'unauthorized' }));
    });
    await new Promise((resolve) => server401.listen(0, '127.0.0.1', resolve));
    const port401 = server401.address().port;

    const store2 = new AccountStore(undefined, path.join(tmpDir, 'pool-probe.json'));
    await store2.upsertBatch([
      {
        id: 'p-ok', uid: 'u-ok', email: 'ok@ent.cn', nickname: 'EntRecover',
        accessToken: 'stale-1', refreshToken: 'rt-ok', tokenType: 'Bearer',
        expiresAt: Date.now() + 60_000, domain: `http://127.0.0.1:${port401}`,
        enterpriseId: 'ent-1', status: 'idle', createdAt: 1, lastUsed: 1
      },
      {
        id: 'p-bad', uid: 'u-bad', email: 'bad@ent.cn', nickname: 'EntDead',
        accessToken: 'stale-2', refreshToken: 'rt-bad', tokenType: 'Bearer',
        expiresAt: Date.now() + 60_000, domain: `http://127.0.0.1:${port401}`,
        enterpriseId: 'ent-1', status: 'idle', createdAt: 1, lastUsed: 1
      }
    ]);
    const mockOAuthProbe = {
      refreshAccessToken: async (rt) => {
        if (rt === 'rt-ok') return { accessToken: 'recovered-tok', refreshToken: 'rt-ok-new', tokenType: 'Bearer', expiresIn: 7200 };
        throw new Error('refresh rejected');
      }
    };
    const autoProbe = new AutoSwitcher(store2, new SeamlessSwitcher(), mockOAuthProbe);
    try {
      const p1 = await autoProbe.probeAccount(store2.get('p-ok'));
      check(
        'probeAccount 遇 401 时通过 refreshAccessToken 自救成功并回写新 Token',
        p1.valid === true && p1.reason === 'refreshed_on_probe' && store2.get('p-ok')?.accessToken === 'recovered-tok',
        JSON.stringify({ p1, tok: store2.get('p-ok')?.accessToken })
      );
      const p2 = await autoProbe.probeAccount(store2.get('p-bad'));
      check(
        'probeAccount 遇 401 且 refresh 也失败时才标记 expired',
        p2.valid === false && store2.get('p-bad')?.status === 'expired',
        JSON.stringify({ p2, status: store2.get('p-bad')?.status })
      );
    } finally {
      server401.close();
      store2.dispose();
    }

    // ── 3. Phase 1: 活跃轮次探测与安全避让 ──
    console.log('\n[测试 3/6] Phase 1 活跃对话轮次探测与 QuotaGuard / 429 避让');
    const projRoot = path.join(tmpDir, 'fake-projects');
    const wsDir = path.join(projRoot, 'ws-a');
    fs.mkdirSync(wsDir, { recursive: true });
    const jsonlFile = path.join(wsDir, 'sess-1.jsonl');
    fs.writeFileSync(jsonlFile, '{"type":"user_message","text":"hi"}\n{"type":"function_call","name":"read_file"}\n', 'utf8');

    const detActive = detectActiveTurn({ projectsDir: projRoot, activeWindowMs: 15_000 });
    check('jsonl 尾行为 function_call 时判定为活跃轮次', detActive.active === true && detActive.lastType === 'function_call', JSON.stringify(detActive));

    setTimeout(() => {
      fs.appendFileSync(jsonlFile, '{"type":"acp-terminal-state","state":"idle"}\n', 'utf8');
    }, 120);
    const waitRes = await waitForTurnIdle({ projectsDir: projRoot, activeWindowMs: 15_000, maxWaitMs: 1500, pollMs: 50, settleMs: 20 });
    check('waitForTurnIdle 等到 acp-terminal-state 后立即返回 idle=true', waitRes.idle === true && !waitRes.timedOut && waitRes.waitedMs >= 100, JSON.stringify(waitRes));

    const detIdle = detectActiveTurn({ projectsDir: projRoot, activeWindowMs: 15_000 });
    check('落回 acp-terminal-state 后判定为空闲态', detIdle.active === false && detIdle.lastType === 'acp-terminal-state', JSON.stringify(detIdle));

    // QuotaGuard 延后测试 + handlePassiveRateLimit 等待收敛测试
    const store3 = new AccountStore(undefined, path.join(tmpDir, 'pool-turn.json'));
    await store3.upsertBatch([
      {
        id: 't1', uid: 'ut1', email: '1@t.cn', nickname: 'T1', accessToken: 'a', refreshToken: 'r', tokenType: 'Bearer',
        expiresAt: Date.now() + 7200e3, domain: 'www.codebuddy.cn', status: 'active', createdAt: 1, lastUsed: 2,
        activityPackage: { total: 100, remain: 2, percent: 2 }
      },
      {
        id: 't2', uid: 'ut2', email: '2@t.cn', nickname: 'T2', accessToken: 'b', refreshToken: 'r', tokenType: 'Bearer',
        expiresAt: Date.now() + 7200e3, domain: 'www.codebuddy.cn', status: 'idle', createdAt: 1, lastUsed: 1,
        activityPackage: { total: 100, remain: 90, percent: 90 }
      }
    ]);
    await store3.setActive('t1');

    let isTurnBusy = true;
    let switchCount = 0;
    let waitCalled = 0;
    const stubSw3 = {
      switchAccount: async (target) => {
        switchCount++;
        await store3.setActive(target.id);
        return { success: true, account: target, message: 'ok' };
      }
    };
    const autoTurn = new AutoSwitcher(store3, stubSw3, undefined, {
      turnDetector: () => ({ active: isTurnBusy, lastType: isTurnBusy ? 'reasoning' : 'acp-terminal-state' }),
      waitTurnIdle: async () => { waitCalled++; return { idle: true, waitedMs: 10, timedOut: false }; },
      quotaDeferMs: 120
    });
    autoTurn.probeAccount = async () => ({ valid: true });
    autoTurn.startQuotaGuard(() => ({ enabled: true, thresholdPercent: 10, cooldownMinutes: 5 }));
    await autoTurn.checkQuotaGuardOnce();
    check('QuotaGuard 检测到活跃轮次时不立即打断切号', switchCount === 0, `switchCount=${switchCount}`);
    isTurnBusy = false;
    await new Promise((r) => setTimeout(r, 260));
    autoTurn.stopQuotaGuard();
    check('活跃轮次结束后 QuotaGuard 延迟定时器自动补切成功', switchCount === 1 && store3.getActive()?.uid === 'ut2', `switchCount=${switchCount}, active=${store3.getActive()?.uid}`);

    await store3.setActive('t1');
    autoTurn.lastAutoSwitchAt = 0;
    await autoTurn.handlePassiveRateLimit('ut1', 'glm-5', Date.now() + 120_000);
    check('handlePassiveRateLimit 在 429 切号前先执行 waitTurnIdle 等待收尾', waitCalled === 1 && switchCount === 2, `waitCalled=${waitCalled}, switchCount=${switchCount}`);

    // 5.1.0 codebuddyNativeChatWorker.log 被动 3004 (401 登录失效) 监听与自动标 expired + 无感切号自愈
    const cw51 = new CooldownLogWatcher();
    const authExpiredEvents = [];
    cw51.on('authExpired', (ev) => authExpiredEvents.push(ev));
    const fakeWorkerLog = path.join(tmpDir, 'codebuddyNativeChatWorker.log');
    const nowIso = new Date();
    const pad2 = (n) => String(n).padStart(2, '0');
    const ts51 = `${nowIso.getFullYear()}-${pad2(nowIso.getMonth() + 1)}-${pad2(nowIso.getDate())} ${pad2(nowIso.getHours())}:${pad2(nowIso.getMinutes())}:${pad2(nowIso.getSeconds())}.442`;
    const testUid51 = 'dddd4444-4444-4444-8444-444444444444';
    cw51.processLine(fakeWorkerLog, `${ts51} [info] [runtime] [AgentHarnessHost] account/provision state=authenticated uid=${testUid51} changed=id(changed)`, false);
    cw51.processLine(fakeWorkerLog, `${ts51} [warning] [runtime] WARN prompt finished with error stopReason=error conversation=b5926093-556e-401f-8b72-726e0bca00e3 request=01a29c7f17ca714582dc8d50c887bcaa code=3004`, true);
    check(
      '5.1.0 codebuddyNativeChatWorker.log 命中 code=3004 时精准提取当前 uid 并触发 authExpired 事件',
      authExpiredEvents.length === 1 && authExpiredEvents[0].uid === testUid51,
      JSON.stringify(authExpiredEvents)
    );

    await store3.setActive('t1');
    autoTurn.probeAccount = async (acc) => {
      if (acc.uid === 'ut1') {
        await store3.updateStatus(acc.id, 'expired');
        return { valid: false, reason: '401 revoked' };
      }
      return { valid: true };
    };
    await autoTurn.handlePassiveAuthExpired('ut1');
    check(
      'handlePassiveAuthExpired: 会话中途撞 3004 且凭证被吊销时，立即将当前死号标 expired 并自动轮换至健康备号',
      store3.get('t1')?.status === 'expired' && store3.getActive()?.uid === 'ut2' && switchCount === 3,
      JSON.stringify({ t1: store3.get('t1')?.status, active: store3.getActive()?.uid, switchCount })
    );
    store3.dispose();

    // ── 4. Phase 2: 5.x 配套补丁运行时语义验证 ──
    console.log('\n[测试 4/6] Phase 2 5.x 配套补丁语义隔离边界实测');
    const ebTr = transformExternalProductBinding(SAMPLE_EXT_BINDING);
    check('external-product-binding 变换命中并带标记', ebTr.ok && ebTr.patched.includes(COMPANION_HOTSWAP_MARKER));
    if (ebTr.ok) {
      const fnBody = ebTr.patched.replace(/export\s+function\s+sameBinding/, 'function sameBinding') + '\nreturn sameBinding;';
      const sameBinding = new Function(fnBody)();
      const pA = { accountId: 'uidA', authMethodId: 'external', credentialDomain: 'copilot.tencent.com', organizationId: null, idp: null };
      const pB = { accountId: 'uidB', authMethodId: 'external', credentialDomain: 'www.codebuddy.cn', organizationId: null, idp: null };
      const entB = { ...pB, organizationId: 'ent-99' };
      const intlB = { ...pB, credentialDomain: 'www.codebuddy.ai' };
      const loggedOut = { ...pB, accountId: '' };
      check(
        'sameBinding: CN 同域个人号 A(copilot.tencent.com)→B(www.codebuddy.cn) 返回 true，跨企业/跨域(.ai)/登出严格返回 false',
        sameBinding(pA, pB) === true && sameBinding(pA, entB) === false && sameBinding(pA, intlB) === false && sameBinding(pA, loggedOut) === false,
        JSON.stringify({ ab: sameBinding(pA, pB), ent: sameBinding(pA, entB), intl: sameBinding(pA, intlB), out: sameBinding(pA, loggedOut) })
      );
    }

    const caTr = transformCodebuddyAuth(SAMPLE_CODEBUDDY_AUTH);
    check('codebuddy-auth 变换命中并带标记', caTr.ok && caTr.patched.includes(COMPANION_HOTSWAP_MARKER));
    if (caTr.ok) {
      const AuthMgr = new Function(caTr.patched.replace(/export\s+class\s+AuthMgr/, 'class AuthMgr') + '\nreturn AuthMgr;')();
      const mgr = new AuthMgr({
        snapshot: { state: 'authenticated', account: { id: 'uidA', authMethodId: 'ext', organization: null } },
        providerIdentity: { idp: null },
        credential: { type: 'bearer', domain: 'copilot.tencent.com' }
      });
      const fenceSame = mgr.checkFence({ account: { id: 'uidB', authMethodId: 'ext', organization: null, providerIdentity: { idp: null } }, credential: { type: 'bearer', domain: 'www.codebuddy.cn' } });
      const fenceEnt = mgr.checkFence({ account: { id: 'uidB', authMethodId: 'ext', organization: { id: 'org1' }, providerIdentity: { idp: null } }, credential: { type: 'bearer', domain: 'www.codebuddy.cn' } });
      const fenceDom = mgr.checkFence({ account: { id: 'uidB', authMethodId: 'ext', organization: null, providerIdentity: { idp: null } }, credential: { type: 'bearer', domain: 'www.codebuddy.ai' } });
      const fenceEmpty = mgr.checkFence({ account: { id: '', authMethodId: 'ext', organization: null, providerIdentity: { idp: null } }, credential: { type: 'bearer', domain: 'www.codebuddy.cn' } });
      check(
        'codebuddy-auth: CN 同域个人号 A→B 令 fenceExisting=false，跨租户/跨域(.ai)/空号严格为 true',
        fenceSame === false && fenceEnt === true && fenceDom === true && fenceEmpty === true,
        JSON.stringify({ fenceSame, fenceEnt, fenceDom, fenceEmpty })
      );
    }

    const nwTr = transformNativeChatWorker(SAMPLE_NATIVE_WORKER);
    check('native-chat-worker 7 处子变换全命中 (含 3e/3f/3g 防 3012 & -32002)', nwTr.ok && nwTr.applied.length === 7, JSON.stringify(nwTr));
    if (nwTr.ok) {
      const api = new Function(nwTr.patched + '\nreturn { CHn, AHn, makeKey, Paa, Uc, gFi, notifyLog, eB, pgr, memCfg, startCu, cuSubs, cuLog, setRr: (x) => { rr = x; } };')();
      const sA1 = { account: { id: 'uA', authMethodId: 'ext', organizationId: null }, credential: { domain: 'www.codebuddy.cn', accessToken: 'tok1' } };
      const sA2 = { account: { id: 'uA', authMethodId: 'ext', organizationId: null }, credential: { domain: 'www.codebuddy.cn', accessToken: 'tok2' } };
      const sB = { account: { id: 'uB', authMethodId: 'ext', organizationId: null }, credential: { domain: 'www.codebuddy.cn', accessToken: 'tok3' } };
      check('CHn 纳入 accessToken：同号换新 Token 或换号均产生新指纹触发 provision', api.CHn(sA1) !== api.CHn(sA2) && api.CHn(sA1) !== api.CHn(sB));
      check(
        'AHn 仅同 UID（含 CN 域别名归一）走 inPlace=1；换 UID 必须返回 false 以驱动 productGate + reprovision 防 -32002',
        api.AHn({ id: 'uA', authMethodId: 'ext', organizationId: null, credentialDomain: 'copilot.tencent.com' }, { id: 'uA', authMethodId: 'ext', organizationId: null, credentialDomain: 'www.codebuddy.cn' }) === true &&
        api.AHn({ id: 'uA', authMethodId: 'ext', organizationId: null, credentialDomain: 'www.codebuddy.cn' }, { id: 'uB', authMethodId: 'ext', organizationId: null, credentialDomain: 'www.codebuddy.cn' }) === false &&
        api.AHn({ id: 'uA', authMethodId: 'ext', organizationId: null, credentialDomain: 'www.codebuddy.cn' }, { id: 'uA', authMethodId: 'ext', organizationId: null, credentialDomain: 'www.codebuddy.ai' }) === false
      );
      const k1 = api.makeKey({ uid: 'uA', enterpriseId: '' }, { accountEndpoint: 'cn' });
      const k2 = api.makeKey({ uid: 'uB', enterpriseId: '' }, { accountEndpoint: 'cn' });
      const kOut = api.makeKey({ uid: '', enterpriseId: '' }, { accountEndpoint: 'cn' });
      check('共享 Harness 分组：个人号 A/B 命中同组不触发 leaveShared，登出切组', api.Paa(k1.account, k2.account) === true && api.Paa(k1.account, kOut.account) === false);

      api.setRr({ account: { uid: 'uA', enterpriseId: '' }, auth: { domain: 'www.codebuddy.cn' }, _cfg: { storePath: 'C:/data/uA/mcp.json', mcpSchemaUrl: 'http://x' } });
      const m1 = api.Uc('/ws');
      api.setRr({ account: { uid: 'uB', enterpriseId: '' }, auth: { domain: 'www.codebuddy.cn' }, _cfg: { storePath: 'C:/data/uB/mcp.json', mcpSchemaUrl: 'http://x' } });
      const m2 = api.Uc('/ws');
      api.setRr({ account: { uid: 'uC', enterpriseId: 'ent-1' }, auth: { domain: 'www.codebuddy.cn' }, _cfg: { storePath: 'C:/data/uC/mcp.json', mcpSchemaUrl: 'http://x' } });
      const m3 = api.Uc('/ws');
      check('MCP Client Stack 缓存键：个人号换 uid 目录复用原连接不重启，切企业租户重建', m1 === m2 && m2 !== m3);

      // 3d: keep_tabs_on_inplace (gFi) 实测
      api.gFi.observe({ account: { uid: 'uA' }, auth: { domain: 'copilot.tencent.com' } }); // 首次启动 -> 1
      api.gFi.observe({ account: { uid: 'uB' }, auth: { domain: 'www.codebuddy.cn' } });    // 同域个人号热切 -> 仍为 1 (不清空 Tab!)
      const afterInPlace = api.notifyLog.length;
      api.gFi.observe({ account: { uid: 'uC', enterpriseId: 'ent-1' }, auth: { domain: 'www.codebuddy.cn' } }); // 切企业号 -> 2
      api.gFi.observe({ account: { uid: 'uD' }, auth: { domain: 'www.codebuddy.ai' } });    // 切国际版 -> 3
      api.gFi.observe(undefined);                                                            // 登出 -> 4
      check(
        'keep_tabs_on_inplace (gFi): 同域个人号切号不发 notifyAccountChange (防清空Tab白屏)，跨企业/跨域/登出正常隔离',
        afterInPlace === 1 && api.notifyLog.length === 4,
        JSON.stringify({ afterInPlace, total: api.notifyLog.length })
      );

      // 3e: product_reprovision_fast (eB + pgr) 实测
      const sharedCfg = { models: ['ds'] };
      const accPersonalA = { state: 'authenticated', account: { id: 'uA' } };
      const accPersonalB = { state: 'authenticated', account: { id: 'uB' } };
      const accEnt1 = { state: 'authenticated', account: { id: 'uE1', organization: { id: 'ent-1' } } };
      const lastPersonal = { configuration: sharedCfg, account: api.eB(accPersonalA) };
      const pgrPersonal = api.pgr(sharedCfg, accPersonalB, lastPersonal);
      const pgrToEnt = api.pgr(sharedCfg, accEnt1, lastPersonal);
      const pgrEntMismatch = api.pgr({ enterpriseId: 'ent-1' }, { state: 'authenticated', account: { id: 'uE2', organization: { id: 'ent-2' } } }, { configuration: sharedCfg, account: api.eB(accEnt1) });
      const pgrOut = api.pgr(sharedCfg, { state: 'unauthenticated' }, lastPersonal);
      check(
        'product_reprovision_fast (eB/pgr): 个人号切个人号 0ms 直接 submit 恢复 productReady，跨企业/登出严格 wait 隔离',
        pgrPersonal.action === 'submit' && pgrToEnt.action === 'wait' && pgrEntMismatch.action === 'wait' && pgrOut.action === 'wait',
        JSON.stringify({ pgrPersonal, pgrToEnt, pgrEntMismatch, pgrOut })
      );

      // 3f: memory_identity_scope (Gn) 实测
      api.setRr({ account: { uid: 'uA' }, auth: { domain: 'copilot.tencent.com' } });
      const idA = api.memCfg.identity();
      api.setRr({ account: { uid: 'uB' }, auth: { domain: 'www.codebuddy.cn' } });
      const idB = api.memCfg.identity();
      api.setRr({ account: { uid: 'uC', enterpriseId: 'ent-1' }, auth: { domain: 'www.codebuddy.cn' } });
      const idEnt = api.memCfg.identity();
      api.setRr({ account: { uid: 'uD' }, auth: { domain: 'www.codebuddy.ai' } });
      const idIntl = api.memCfg.identity();
      api.setRr(undefined);
      const idOut = api.memCfg.identity();
      check(
        'memory_identity_scope (Gn): 同域个人号切号 memory identity 稳定不变 (根治 3012 MEMORY_IDENTITY_CHANGED)，跨企业/跨域/登出严格变化',
        idA === idB && idB !== idEnt && idB !== idIntl && idB !== idOut,
        JSON.stringify({ idA, idB, idEnt, idIntl, idOut })
      );

      // 3g: computer_use_scope 实测
      api.setRr({ account: { uid: 'uA' }, auth: { domain: 'copilot.tencent.com' } });
      api.startCu();
      api.cuSubs[0]({ account: { uid: 'uB' }, auth: { domain: 'www.codebuddy.cn' } }); // 同域个人号 -> 不撤销
      const cuAfterPersonal = api.cuLog.length;
      api.cuSubs[0]({ account: { uid: 'uC', enterpriseId: 'ent-1' }, auth: { domain: 'www.codebuddy.cn' } }); // 切企业 -> 撤销 1
      api.cuSubs[0](undefined); // 登出 -> 撤销 2
      check(
        'computer_use_scope: 个人号热切不误撤销授权，跨企业与登出严格撤销',
        cuAfterPersonal === 0 && api.cuLog.length === 2,
        JSON.stringify({ cuAfterPersonal, total: api.cuLog.length })
      );
    }

    // 锚点漂移优雅降级测试
    const driftRoot = path.join(tmpDir, 'drift-app');
    const driftMain = path.join(driftRoot, 'out', 'main.js');
    const driftWorker = path.join(driftRoot, 'out', 'vs', 'code', 'node', 'codebuddyNativeChatWorker', 'index.js');
    fs.mkdirSync(path.dirname(driftWorker), { recursive: true });
    fs.writeFileSync(driftMain, SAMPLE_CLEAN_MAIN_5X, 'utf8');
    fs.writeFileSync(driftWorker, 'export const drifted = 1;\n', 'utf8');
    const peDrift = new PatchEngine({ mainJsPath: driftMain });
    const driftRes = peDrift.healPatch(driftMain);
    check(
      '配套锚点漂移时优雅降级为 skipped_drifted，绝不阻断 main.js 补丁主链路',
      driftRes.success === true && driftRes.companionSummary?.reports.some((r) => r.id === 'native_chat_worker' && r.status === 'skipped_drifted'),
      JSON.stringify(driftRes.companionSummary)
    );

    // ── 5. Phase 2: 只读目录 companionCopies 打包提权 + 字节级验收 ──
    console.log('\n[测试 5/6] Phase 2 只读目录 companionCopies 打包单次提权与防假验收');
    const roApp = path.join(tmpDir, 'ro-app');
    const roMain = path.join(roApp, 'out', 'main.js');
    const roWorker = path.join(roApp, 'out', 'vs', 'code', 'node', 'codebuddyNativeChatWorker', 'index.js');
    const roRuntime = path.join(roApp, 'extensions', 'genie', 'harness', 'node_modules', '@tencent-ai', 'agent-harness', 'lib', 'runtime');
    const roEb = path.join(roRuntime, 'external-product-binding.js');
    const roCa = path.join(roRuntime, 'codebuddy-auth.js');
    fs.mkdirSync(path.dirname(roWorker), { recursive: true });
    fs.mkdirSync(roRuntime, { recursive: true });
    fs.writeFileSync(roMain, SAMPLE_CLEAN_MAIN_5X, 'utf8');
    fs.writeFileSync(roWorker, SAMPLE_NATIVE_WORKER, 'utf8');
    fs.writeFileSync(roEb, SAMPLE_EXT_BINDING, 'utf8');
    fs.writeFileSync(roCa, SAMPLE_CODEBUDDY_AUTH, 'utf8');

    const origWrite = fs.writeFileSync;
    const origCopy = fs.copyFileSync;
    const isRo = (p) => typeof p === 'string' && path.resolve(p).startsWith(path.resolve(roApp));
    fs.writeFileSync = (p, d, o) => { if (isRo(p)) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; } return origWrite.call(fs, p, d, o); };
    fs.copyFileSync = (s, d, m) => { if (isRo(d)) { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; } return origCopy.call(fs, s, d, m); };
    let roHeal;
    try {
      const peRo = new PatchEngine({ mainJsPath: roMain, stagedPatchDir: path.join(tmpDir, 'ro-stage') });
      roHeal = peRo.healPatch(roMain);
    } finally {
      fs.writeFileSync = origWrite;
      fs.copyFileSync = origCopy;
    }
    const roPlan = roHeal?.elevationPlan;
    check(
      '只读目录同时暂存 main.js + 3 个配套文件到同一 elevationPlan.companionCopies',
      roHeal?.needsElevation === true && (roPlan?.companionCopies?.length || 0) === 3,
      JSON.stringify({ needsElevation: roHeal?.needsElevation, copies: roPlan?.companionCopies?.length })
    );
    const psArt = buildElevationArtifacts('win32', roPlan, path.join(tmpDir, 'ro-ps'));
    check(
      '单次提权 PowerShell 脚本同时覆盖 main.js 与全部 3 个配套文件',
      psArt.scriptContent.includes('codebuddyNativeChatWorker') && psArt.scriptContent.includes('external-product-binding.js') && psArt.scriptContent.includes('codebuddy-auth.js')
    );

    // 假装只复制了 main.js 漏复制 companion -> 必须被字节级核验拦下
    const pePartial = new PatchEngine({
      mainJsPath: roMain,
      elevateRunner: async (p) => {
        if (p.stagedOriginPath && p.originPath) fs.copyFileSync(p.stagedOriginPath, p.originPath);
        fs.copyFileSync(p.stagedMainPath, p.mainJsPath);
        return { code: 0, stdout: '', stderr: '' };
      }
    });
    const partialRes = await pePartial.applyElevatedPatch(roPlan);
    check(
      '提权漏复制 companion 文件时被字节级验收拦下 (ELEVATION_VERIFY_FAILED)',
      partialRes.success === false && partialRes.error === 'ELEVATION_VERIFY_FAILED',
      JSON.stringify(partialRes)
    );

    // 全部复制成功 -> 验收通过并清理全部 staged
    const peFull = new PatchEngine({
      mainJsPath: roMain,
      elevateRunner: async (p) => {
        if (p.stagedOriginPath && p.originPath) fs.copyFileSync(p.stagedOriginPath, p.originPath);
        fs.copyFileSync(p.stagedMainPath, p.mainJsPath);
        for (const c of p.companionCopies || []) {
          if (c.stagedOriginPath && c.originPath) fs.copyFileSync(c.stagedOriginPath, c.originPath);
          fs.copyFileSync(c.stagedPath, c.targetPath);
        }
        return { code: 0, stdout: '', stderr: '' };
      }
    });
    const fullRes = await peFull.applyElevatedPatch(roPlan);
    check(
      '提权全部复制完成后验收通过且 3 个配套文件均已带标记并清理 staged',
      fullRes.success === true &&
      fs.readFileSync(roWorker, 'utf8').includes(COMPANION_HOTSWAP_MARKER) &&
      fs.readFileSync(roEb, 'utf8').includes(COMPANION_HOTSWAP_MARKER) &&
      fs.readFileSync(roCa, 'utf8').includes(COMPANION_HOTSWAP_MARKER) &&
      (roPlan.companionCopies || []).every((c) => !fs.existsSync(c.stagedPath)),
      JSON.stringify(fullRes)
    );

    // ── 6. Phase 2: 本机真实 CodeBuddy 5.x & WorkBuddy 5.x 隔离沙盒端到端实测 ──
    console.log('\n[测试 6/6] 本机真实 5.x 文件隔离沙盒端到端实测');
    const candidateRoots = [
      process.env.BUDDYRELAY_REAL_CB_ROOT,
      ...(PATHS.CANDIDATE_MAIN_JS_PATHS || []).map((p) => path.dirname(path.dirname(p)))
    ].filter(Boolean);
    const realCbRoot = candidateRoots.find((root) => {
      const m = path.join(root, 'out', 'main.js');
      const w = path.join(root, 'out', 'vs', 'code', 'node', 'codebuddyNativeChatWorker', 'index.js');
      const rt = path.join(root, 'extensions', 'genie', 'harness', 'node_modules', '@tencent-ai', 'agent-harness', 'lib', 'runtime');
      return fs.existsSync(m) && fs.existsSync(w) && fs.existsSync(path.join(rt, 'external-product-binding.js')) && fs.existsSync(path.join(rt, 'codebuddy-auth.js'));
    }) || '';
    const realCbMain = realCbRoot ? path.join(realCbRoot, 'out', 'main.js') : '';
    const realCbOrigin = realCbMain ? `${realCbMain}.byok-origin` : '';
    const realCbWorker = realCbRoot ? path.join(realCbRoot, 'out', 'vs', 'code', 'node', 'codebuddyNativeChatWorker', 'index.js') : '';
    const realCbRuntime = realCbRoot ? path.join(realCbRoot, 'extensions', 'genie', 'harness', 'node_modules', '@tencent-ai', 'agent-harness', 'lib', 'runtime') : '';
    const realCbEb = realCbRuntime ? path.join(realCbRuntime, 'external-product-binding.js') : '';
    const realCbCa = realCbRuntime ? path.join(realCbRuntime, 'codebuddy-auth.js') : '';

    if (realCbRoot && fs.existsSync(realCbMain) && fs.existsSync(realCbWorker) && fs.existsSync(realCbEb) && fs.existsSync(realCbCa)) {
      const mirror = path.join(tmpDir, 'real-cb-mirror');
      const mMain = path.join(mirror, 'out', 'main.js');
      const mWorker = path.join(mirror, 'out', 'vs', 'code', 'node', 'codebuddyNativeChatWorker', 'index.js');
      const mRt = path.join(mirror, 'extensions', 'genie', 'harness', 'node_modules', '@tencent-ai', 'agent-harness', 'lib', 'runtime');
      const mEb = path.join(mRt, 'external-product-binding.js');
      const mCa = path.join(mRt, 'codebuddy-auth.js');
      fs.mkdirSync(path.dirname(mWorker), { recursive: true });
      fs.mkdirSync(mRt, { recursive: true });

      const cleanMainSrc = fs.existsSync(realCbOrigin) ? fs.readFileSync(realCbOrigin, 'utf8') : fs.readFileSync(realCbMain, 'utf8');
      const cleanWorkerSrc = fs.existsSync(`${realCbWorker}.byok-origin`) ? fs.readFileSync(`${realCbWorker}.byok-origin`, 'utf8') : fs.readFileSync(realCbWorker, 'utf8');
      const cleanEbSrc = fs.existsSync(`${realCbEb}.byok-origin`) ? fs.readFileSync(`${realCbEb}.byok-origin`, 'utf8') : fs.readFileSync(realCbEb, 'utf8');
      const cleanCaSrc = fs.existsSync(`${realCbCa}.byok-origin`) ? fs.readFileSync(`${realCbCa}.byok-origin`, 'utf8') : fs.readFileSync(realCbCa, 'utf8');
      fs.writeFileSync(mMain, cleanMainSrc, 'utf8');
      fs.writeFileSync(mWorker, cleanWorkerSrc, 'utf8');
      fs.writeFileSync(mEb, cleanEbSrc, 'utf8');
      fs.writeFileSync(mCa, cleanCaSrc, 'utf8');

      const peReal = new PatchEngine({ mainJsPath: mMain });
      const swReal = new SeamlessSwitcher({ mainJsPath: mMain });
      const res1 = peReal.healPatch(mMain);
      const patchedMain = fs.readFileSync(mMain, 'utf8');
      check(
        '真实 CodeBuddy 5.1.0 main.js 注入 R10 + 全部 6 处 5.x 守卫（AE/RP/PG/TS/AR/SP）且语法校验通过',
        res1.success &&
        patchedMain.includes(PATCH_V5.V5_MARKER) &&
        patchedMain.includes('/*__BYOK_AE_S__*/') &&
        patchedMain.includes('/*__BYOK_RP_S__*/') &&
        patchedMain.includes('/*__BYOK_PG_S__*/') &&
        patchedMain.includes('/*__BYOK_TS_S__*/') &&
        patchedMain.includes('/*__BYOK_AR_S__*/') &&
        patchedMain.includes('/*__BYOK_SP_S__*/'),
        JSON.stringify({ ok: res1.success, msg: res1.message })
      );
      const nwReport = res1.companionSummary?.reports.find((r) => r.id === 'native_chat_worker');
      check(
        '真实 CodeBuddy 5.1.0 全部 3 个配套文件（含 Worker 全部 8 项子补丁）注入且语法校验 100% 通过',
        res1.companionSummary?.detectedCount === 3 &&
        res1.companionSummary?.activeCount === 3 &&
        res1.companionSummary?.repatchedCount === 3 &&
        nwReport?.detail === 'provision_token_sync+shared_harness_group+mcp_keepalive+keep_tabs_on_inplace+product_reprovision_fast+memory_identity_scope+computer_use_scope+remote_discovery_authority_ci',
        JSON.stringify(res1.companionSummary)
      );

      // 模拟旧版 V2 已落盘场景 -> 升级至 V4 自动借 .byok-origin 无损覆写
      fs.writeFileSync(mWorker, '/*__BYOK_HOTSWAP_V2__*/\n' + cleanWorkerSrc, 'utf8');
      const upRes = peReal.healPatch(mMain);
      check(
        '旧版 HOTSWAP_V2 自动借 .byok-origin 无损升级至 V4',
        upRes.success && upRes.companionSummary?.repatchedCount === 1 && fs.readFileSync(mWorker, 'utf8').includes(COMPANION_HOTSWAP_MARKER),
        JSON.stringify(upRes.companionSummary)
      );

      const tFast0 = Date.now();
      const res2 = peReal.healPatch(mMain);
      const fastMs = Date.now() - tFast0;
      check(
        `二次 healPatch 命中 stat 缓存瞬返 (${fastMs}ms, repatched=false)`,
        res2.success && res2.repatched === false && fastMs < 150,
        JSON.stringify({ fastMs, repatched: res2.repatched })
      );

      const doc = swReal.runDoctor(mMain, path.join(mirror, 'missing.log'));
      const compCheck = doc.checks.find((c) => c.id === 'companion_hotswap');
      check('runDoctor 报告 5.x companion_hotswap 3/3 就绪', Boolean(compCheck && compCheck.ok), JSON.stringify(compCheck));

      const stripped = peReal.stripInjectedPatch(patchedMain);
      check(
        'stripInjectedPatch 可把注入后的真实 5.1.0 main.js 精确还原至与干净原版逐字节一致',
        stripped !== null && stripped === cleanMainSrc,
        stripped === null ? 'stripped=null' : `len=${stripped.length} vs clean=${cleanMainSrc.length}`
      );

      const restored = peReal.restoreOriginal(mMain);
      check(
        'restoreOriginal 将 main.js 与全部 3 个配套文件逐字节还原为原版',
        restored.success &&
        fs.readFileSync(mMain, 'utf8') === cleanMainSrc &&
        fs.readFileSync(mWorker, 'utf8') === cleanWorkerSrc &&
        fs.readFileSync(mEb, 'utf8') === cleanEbSrc &&
        fs.readFileSync(mCa, 'utf8') === cleanCaSrc,
        JSON.stringify(restored)
      );
    } else {
      console.log('  SKIP  本机未检测到 CodeBuddy CN 5.x 安装目录，跳过真实文件镜像实测');
    }

    // WorkBuddy 5.x app.asar.unpacked 路径解析与补丁校验（按需通过环境变量指定本地安装目录）
    const wbUnpackedRt = process.env.BUDDYRELAY_WORKBUDDY_RT || '';
    if (wbUnpackedRt && fs.existsSync(path.join(wbUnpackedRt, 'external-product-binding.js')) && fs.existsSync(path.join(wbUnpackedRt, 'codebuddy-auth.js'))) {
      const wbMirror = path.join(tmpDir, 'wb-mirror');
      const wbMain = path.join(wbMirror, 'app', 'out', 'main.js');
      const wbRt = path.join(wbMirror, 'app.asar.unpacked', 'node_modules', '@genie', 'agent-harness', 'lib', 'runtime');
      fs.mkdirSync(path.dirname(wbMain), { recursive: true });
      fs.mkdirSync(wbRt, { recursive: true });
      fs.writeFileSync(wbMain, SAMPLE_CLEAN_MAIN_5X, 'utf8');
      fs.copyFileSync(path.join(wbUnpackedRt, 'external-product-binding.js'), path.join(wbRt, 'external-product-binding.js'));
      fs.copyFileSync(path.join(wbUnpackedRt, 'codebuddy-auth.js'), path.join(wbRt, 'codebuddy-auth.js'));

      const wbPaths = resolveCompanionPaths(wbMain);
      const peWb = new PatchEngine({ mainJsPath: wbMain });
      const wbHeal = peWb.healPatch(wbMain);
      check(
        '真实 WorkBuddy 5.13.2 app.asar.unpacked 路径解析 + 双文件补丁与语法校验 100% 通过',
        Boolean(wbPaths.external_product_binding && wbPaths.codebuddy_auth) &&
        wbHeal.success &&
        wbHeal.companionSummary?.detectedCount === 2 &&
        wbHeal.companionSummary?.activeCount === 2,
        JSON.stringify({ wbPaths, summary: wbHeal.companionSummary })
      );
      restoreCompanionPatches(wbMain);
    }

    // ── 7. 防令牌吊销四项核心加固回归实测 ──
    console.log('\n[测试 7/7] 防令牌吊销加固：V5_R10 补丁语义 / 双向令牌单调同步 / 一次性 RT 拒签黑名单');
    const vm = require('node:vm');
    const hts = require(path.join(ROOT, 'out', 'hostTokenSync.js'));
    const { OAuthService } = require(path.join(ROOT, 'out', 'oauthService.js'));

    // 7a. V5_R10 三个新守护补丁运行时语义验证（doRefreshSession 回推 / Xpi 24h 守卫 / Tqe 热切 45s 防抖）
    const sampleR10Main = [
      SAMPLE_CLEAN_MAIN_5X,
      'class RefreshHost {',
      '  constructor(){ this.currentSession=null; this._onDidChangeSession={fire(){}}; this.synced=null; }',
      '  __byokWriteTokenSync(s){ this.synced=s; }',
      '  async storeSession(){}',
      '  async testRefresh(n){ n&&(n.auth.lastRefreshTime=Date.now(),await this.storeSession(n),this.currentSession=n,this._onDidChangeSession.fire(n),this.ok=1); }',
      '}',
      'var sze=600*1e3,oze=300*1e3;',
      'function Xpi(e,t){if(!e?.auth.refreshToken)return!1;const i=e.auth.expiresAt||0;if(i>0&&i-t<=sze)return!0;const r=e.auth.lastRefreshTime||0;return r>0&&t-r>=oze}',
      'var Iqe=500,kqe=5000;',
      'class PresenceHost {',
      '  constructor(){ this.restoreSettled=true; this.deps={}; this.lastDelay=-1; }',
      '  schedule(ms){ this.lastDelay=ms; }',
      '  trigger(){ this.schedule(this.restoreSettled?this.deps.loginDelayMs??Iqe:this.deps.restoreDelayMs??kqe); }',
      '}'
    ].join('\n');
    const r10File = path.join(tmpDir, 'r10-unit.js');
    fs.writeFileSync(r10File, sampleR10Main, 'utf8');
    const peR10 = new PatchEngine({ mainJsPath: r10File });
    const r10Heal = peR10.healPatch(r10File);
    const r10Src = fs.readFileSync(r10File, 'utf8');
    const r10Stripped = peR10.stripInjectedPatch(r10Src);
    const sandbox = { globalThis: {}, Date, Math, process, Buffer, console, setTimeout, clearTimeout, setInterval, clearInterval };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(`${r10Src}\nglobalThis.__exports = { RefreshHost, Xpi, PresenceHost };`, sandbox);
    const { RefreshHost, Xpi, PresenceHost } = sandbox.__exports;
    const rh = new RefreshHost();
    await rh.testRefresh({ account: { uid: 'u1' }, auth: { accessToken: 'a', refreshToken: 'r' } });
    const nowT = Date.now();
    const xpiSkip20d = Xpi({ auth: { refreshToken: 'rt', expiresAt: nowT + 20 * 86400_000, lastRefreshTime: nowT - 10 * 60_000 } }, nowT);
    const xpiRun6h = Xpi({ auth: { refreshToken: 'rt', expiresAt: nowT + 6 * 3600_000, lastRefreshTime: nowT - 10 * 60_000 } }, nowT);
    const ph = new PresenceHost();
    sandbox.__byokInPlace = null;
    ph.trigger();
    const normalDelay = ph.lastDelay;
    sandbox.__byokInPlace = { uid: 'u1', until: Date.now() + 15_000 };
    ph.trigger();
    const inplaceDelay = ph.lastDelay;
    const strippedClean = Boolean(
      r10Stripped &&
      !r10Stripped.includes(PATCH_V5.V5_MARKER) &&
      !r10Stripped.includes('__BYOK_TS_S__') &&
      !r10Stripped.includes('__BYOK_AR_S__') &&
      !r10Stripped.includes('__BYOK_SP_S__') &&
      r10Stripped.includes('return r>0&&t-r>=oze}') &&
      r10Stripped.includes('this.schedule(this.restoreSettled?this.deps.loginDelayMs??Iqe:this.deps.restoreDelayMs??kqe)')
    );
    check(
      'V5_R10 补丁运行语义：doRefreshSession 回推、Xpi >24h 抑制休眠强刷、Tqe 热切防抖 45s 且无损还原',
      r10Heal.success &&
      rh.synced?.account?.uid === 'u1' &&
      xpiSkip20d === false &&
      xpiRun6h === true &&
      normalDelay === 500 &&
      inplaceDelay === 45_000 &&
      strippedClean,
      JSON.stringify({ synced: Boolean(rh.synced), xpiSkip20d, xpiRun6h, normalDelay, inplaceDelay, strippedClean })
    );

    // 7b. HostTokenSync JWT iat 单调同步（新 RT 覆盖旧 RT、旧快照绝不回退覆写）+ 本地 SharedAuth 导入
    const makeJwt = (sub, iat, exp, jti) => {
      const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
      return `${b64({ alg: 'RS256' })}.${b64({ sub, iat, exp, jti })}.sig`;
    };
    const syncDir = path.join(tmpDir, 'token-sync');
    fs.mkdirSync(syncDir, { recursive: true });
    const syncPool = new AccountStore(undefined, path.join(syncDir, 'pool.json'));
    const uidSync = 'eeee5555-5555-4555-8555-555555555555';
    const oldAt = makeJwt(uidSync, 1700000000, 1900000000, 'at-old');
    const oldRt = makeJwt(uidSync, 1700000000, 1900000000, 'rt-old');
    const newAt = makeJwt(uidSync, 1700086400, 1900086400, 'at-new');
    const newRt = makeJwt(uidSync, 1700086400, 1900086400, 'rt-new');
    await syncPool.upsert({
      id: 'acc-sync-1', uid: uidSync, email: 'acc-sync@example.test', nickname: '测试账号A',
      accessToken: oldAt, refreshToken: oldRt, tokenType: 'Bearer',
      expiresAt: 1900000000 * 1000, domain: 'www.codebuddy.cn', status: 'idle', createdAt: 1, lastUsed: 1
    });
    const syncFile = path.join(syncDir, 'byok-token-sync.json');
    const sharedDir = path.join(syncDir, 'shared-auth');
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.writeFileSync(syncFile, JSON.stringify({ uid: uidSync, accessToken: newAt, refreshToken: newRt, expiresAt: 1900086400 * 1000, domain: 'www.codebuddy.cn' }), 'utf8');
    const syncedCnt1 = await hts.syncHostTokensToStore(syncPool, { syncFilePath: syncFile, sharedAuthDir: sharedDir });
    // 写入比池内更旧的 SharedAuth 文件，必须被 JWT iat 单调守卫拒绝，绝不回退！
    fs.writeFileSync(syncFile, JSON.stringify({ uid: uidSync, accessToken: oldAt, refreshToken: oldRt, expiresAt: 1900000000 * 1000, domain: 'www.codebuddy.cn' }), 'utf8');
    const syncedCnt2 = await hts.syncHostTokensToStore(syncPool, { syncFilePath: syncFile, sharedAuthDir: sharedDir });
    fs.writeFileSync(path.join(sharedDir, 'Tencent-Cloud.genie-ide-cn@codebuddycn.info'), JSON.stringify({
      account: { uid: '99999999-1111-4111-8111-111111111111', nickname: '本地号' },
      auth: { accessToken: newAt, refreshToken: newRt, domain: 'www.codebuddy.cn', expiresAt: 1900086400 * 1000 }
    }), 'utf8');
    const localImp = hts.readHostSharedAccountForImport('99999999-1111-4111-8111-111111111111', { syncFilePath: path.join(syncDir, 'none.json'), sharedAuthDir: sharedDir });
    check(
      'HostTokenSync: JWT iat 单调更新最新 RT、拒绝旧快照回退覆写，并支持无 Cockpit 本地直导',
      syncedCnt1 === 1 && syncPool.get('acc-sync-1')?.refreshToken === newRt && syncedCnt2 === 0 && localImp?.nickname === '本地号',
      JSON.stringify({ syncedCnt1, syncedCnt2, curRtEq: syncPool.get('acc-sync-1')?.refreshToken === newRt, localImp: localImp?.nickname })
    );

    // 7c. OAuthService 一次性 RT 永久拒签黑名单（401/12153 后绝不重放）+ AutoSwitcher.runHealthCycle 不反复重放死 RT
    let refreshHttpHits = 0;
    const rejectServer = http.createServer((_req, res) => {
      refreshHttpHits++;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 12153, msg: 'refresh token revoked' }));
    });
    await new Promise((resolve) => rejectServer.listen(0, '127.0.0.1', resolve));
    const rejPort = rejectServer.address().port;
    const realOAuth = new OAuthService(`http://127.0.0.1:${rejPort}`, { rejectedStorePath: path.join(syncDir, 'rejected-rt.json') });
    const revokedRt = makeJwt(uidSync, 1700000100, 1900000100, 'jti-revoked-12153');
    try {
      await syncPool.upsert({
        id: 'acc-revoked-rt', uid: 'uid-revoked-rt', email: 'rev@t.cn', nickname: 'Rev',
        accessToken: oldAt, refreshToken: revokedRt, tokenType: 'Bearer',
        expiresAt: Date.now() - 10_000, domain: `http://127.0.0.1:${rejPort}`, status: 'expired', createdAt: 1, lastUsed: 1
      });
      const autoRej = new AutoSwitcher(syncPool, new SeamlessSwitcher(), realOAuth);
      await autoRej.runHealthCycle(); // 首次尝试 -> 命中 12153 -> 打入黑名单（且 retries=0 仅 1 次 HTTP！）
      autoRej.lastRefreshFailAt.clear(); // 模拟 10 分钟后冷却到期再次巡检
      await autoRej.runHealthCycle(); // 黑名单拦截 -> 0 次 HTTP 重放！
      let blockedErr = null;
      try { await realOAuth.refreshAccessToken(revokedRt); } catch (e) { blockedErr = e; }
      check(
        '一次性 RT 遇 12153 拒签：retries=0 仅发 1 次请求即打入黑名单，后续巡检与手动刷新 0 次重放',
        refreshHttpHits === 1 && realOAuth.isRefreshTokenRejected(revokedRt) && Boolean(blockedErr?.alreadyRejected),
        JSON.stringify({ refreshHttpHits, rejected: realOAuth.isRefreshTokenRejected(revokedRt), alreadyRejected: blockedErr?.alreadyRejected })
      );
    } finally {
      rejectServer.close();
      syncPool.dispose();
    }

    // ── 8. v1.4.18 Issue #11/#7/#6/#8 专项回归 ──
    console.log('\n[测试 8/9] v1.4.18 回归：图灵盾设备头 / 重授权推宿主 / Watcher PID 活性 / WSL 远程大小写 / 非 CodeBuddy 宿主拦截');
    const { isSupportedCodeBuddyHost } = require(path.join(ROOT, 'out', 'host.js'));
    const { buildRestartHelperSource, resolveHostGuiExecutable } = require(path.join(ROOT, 'out', 'restartHelper.js'));

    // 8a. #11 OAuthService 图灵盾 X-Device-Token 与 deviceReportHeaders 透传 + 异常优雅降级
    const seenAuthHeaders = [];
    const dtServer = http.createServer((req, res) => {
      seenAuthHeaders.push({ url: req.url, headers: { ...req.headers } });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.startsWith('/v2/plugin/auth/state')) {
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { state: 'st-dt-1', authUrl: 'https://example.test/auth' } }));
      } else if (req.url.startsWith('/v2/plugin/auth/token/refresh')) {
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { accessToken: 'at-ref', refreshToken: 'rt-ref', expiresIn: 7200 } }));
      } else if (req.url.startsWith('/v2/plugin/auth/token')) {
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { accessToken: 'at-new', refreshToken: 'rt-new', expiresIn: 7200, domain: 'www.codebuddy.cn' } }));
      } else {
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: {} }));
      }
    });
    await new Promise((resolve) => dtServer.listen(0, '127.0.0.1', resolve));
    const dtPort = dtServer.address().port;
    try {
      const oauthDt = new OAuthService(`http://127.0.0.1:${dtPort}`, {
        rejectedStorePath: path.join(tmpDir, 'dt-rej.json'),
        deviceTokenProvider: async (req) => ({
          'X-Device-Token': `ts-${req.kind}-${req.state || req.enterpriseId || 'personal'}`,
          'X-Ignored-Header': 'must-be-filtered'
        })
      });
      await oauthDt.createAuthState('ide');
      await oauthDt.pollToken('st-dt-1', { timeoutMs: 3000, intervalMs: 50 });
      await oauthDt.refreshAccessToken('rt-old-1', undefined, 'ent-99');

      const stateReq = seenAuthHeaders.find((r) => r.url.includes('/auth/state'));
      const tokenReq = seenAuthHeaders.find((r) => r.url.includes('/auth/token?'));
      const refreshReq = seenAuthHeaders.find((r) => r.url.includes('/auth/token/refresh'));
      check(
        '#11 OAuth auth/state + auth/token + refresh 透传图灵盾 X-Device-Token 与设备身份头并过滤非法键',
        Boolean(
          stateReq?.headers['x-device-id'] &&
          stateReq?.headers['x-client-platform'] &&
          tokenReq?.headers['x-device-token'] === 'ts-auth-token-st-dt-1' &&
          !tokenReq?.headers['x-ignored-header'] &&
          refreshReq?.headers['x-device-token'] === 'ts-refresh-ent-99' &&
          refreshReq?.headers['x-device-id']
        ),
        JSON.stringify({ state: stateReq?.headers, token: tokenReq?.headers, refresh: refreshReq?.headers })
      );

      // 图灵盾命令抛错时绝不阻断认证
      const oauthFallback = new OAuthService(`http://127.0.0.1:${dtPort}`, {
        rejectedStorePath: path.join(tmpDir, 'dt-rej2.json'),
        deviceTokenProvider: async () => { throw new Error('command not found'); }
      });
      const fbTok = await oauthFallback.refreshAccessToken('rt-old-2');
      check('#11 图灵盾命令缺失或抛错时静默降级不阻断 Token 刷新', fbTok.accessToken === 'at-ref', JSON.stringify(fbTok));
    } finally {
      dtServer.close();
    }

    // 8b. #7 Watcher PID 状态文件优先判定活性 + restartHelper 支持 restoreArgs 与主程序 exe 推导
    const wDir = path.join(tmpDir, 'watcher-pid-test');
    fs.mkdirSync(wDir, { recursive: true });
    const wMain = path.join(wDir, 'main.js');
    const wLog = path.join(wDir, 'byok-watcher.log');
    const wState = path.join(wDir, 'byok-watcher-state.json');
    fs.writeFileSync(wMain, SAMPLE_CLEAN_MAIN_5X, 'utf8');
    // 故意把旧 log 改成比 main.js 早 10 分钟，模拟长期未写日志
    fs.writeFileSync(wLog, 'old boot\n', 'utf8');
    const oldDate = new Date(Date.now() - 600_000);
    fs.utimesSync(wLog, oldDate, oldDate);
    fs.writeFileSync(wState, JSON.stringify({ pid: process.pid, marker: PATCH_V5.REVISION, startedAt: Date.now() }), 'utf8');
    const swPid = new SeamlessSwitcher({ mainJsPath: wMain });
    const aliveByPid = swPid.isWatcherAlive(wMain, wLog);
    // 换成死 PID 后应回落为 false
    fs.writeFileSync(wState, JSON.stringify({ pid: 9999999, marker: PATCH_V5.REVISION, startedAt: Date.now() }), 'utf8');
    const deadByPid = swPid.isWatcherAlive(wMain, wLog);
    const helperSrc = buildRestartHelperSource(path.join(wDir, 'restart.log'));
    const fakeAppDir = path.join(tmpDir, 'fake-cb', 'resources', 'app');
    fs.mkdirSync(fakeAppDir, { recursive: true });
    const fakeGuiExe = path.join(tmpDir, 'fake-cb', 'CodeBuddy CN.exe');
    fs.writeFileSync(fakeGuiExe, '', 'utf8');
    const resolvedGui = process.platform === 'win32'
      ? resolveHostGuiExecutable('C:\\Windows\\node.exe', fakeAppDir) === fakeGuiExe
      : typeof resolveHostGuiExecutable(process.execPath, fakeAppDir) === 'string';
    check(
      '#7 Watcher 活 PID 状态文件消除 mtime 误判重启，且 restartHelper 透传 restoreArgs 与主程序推导',
      aliveByPid === true && deadByPid === false && helperSrc.includes('extraArgs') && helperSrc.includes('maxAttempts = 4') && resolvedGui,
      JSON.stringify({ aliveByPid, deadByPid, resolvedGui })
    );

    // 8c. #6 WSL 远程工作区 authority 大小写无关校验 + V5_R11 catalog runtime_sources 冲突清理
    const sampleWslWorker = `${SAMPLE_NATIVE_WORKER}\nfunction rCe(e){return e}function checkWsl(n,auth){let s=!1;try{let w=new URL(n??"");s=auth===void 0?w.protocol==="file:"&&w.host==="":w.protocol==="vscode-remote:"&&rCe(w.host)===auth}catch{}return s}\nclass WslHost{constructor(auth){this.options={authority:auth}}ok(n){let s=!1;try{let w=new URL(n??"");s=this.options.authority===void 0?w.protocol==="file:"&&w.host==="":w.protocol==="vscode-remote:"&&rCe(w.host)===this.options.authority}catch{}return s}}`;
    const wslRes = transformNativeChatWorker(sampleWslWorker);
    let wslCasePass = false;
    if (wslRes.ok) {
      const sbWsl = { URL, String, JSON, Boolean, globalThis: {} };
      sbWsl.globalThis = sbWsl;
      vm.runInNewContext(`${wslRes.patched}\nglobalThis.__WslHost = WslHost;`, sbWsl);
      const h = new sbWsl.__WslHost('wsl+Ubuntu-22.04');
      wslCasePass = h.ok('vscode-remote://wsl+Ubuntu-22.04/home/user/proj') === true && h.ok('vscode-remote://wsl+Debian/home/user/proj') === false;
    }
    check(
      '#6 WSL 远程 authority 大小写无关热修（wsl+Ubuntu-22.04 经 URL 小写化不再报 unverified-workspace-source）+ V5_R11 runtime_sources 冲突清理',
      wslRes.ok &&
      wslRes.applied.includes('remote_discovery_authority_ci') &&
      wslCasePass &&
      PATCH_V5.WATCHER_METHODS.includes('byok-watcher-state.json') &&
      PATCH_V5.WATCHER_METHODS.includes('DELETE FROM conversation_runtime_sources'),
      JSON.stringify({ ok: wslRes.ok, applied: wslRes.ok ? wslRes.applied : wslRes.reason, wslCasePass })
    );

    // 8d. #8 非 CodeBuddy 宿主拦截
    check(
      '#8 非 CodeBuddy 宿主拦截：拒绝 Visual Studio Code / Cursor，放行 CodeBuddy CN / WorkBuddy / 离线空串',
      isSupportedCodeBuddyHost('Visual Studio Code') === false &&
      isSupportedCodeBuddyHost('Cursor') === false &&
      isSupportedCodeBuddyHost('CodeBuddy CN') === true &&
      isSupportedCodeBuddyHost('WorkBuddy Code CN') === true &&
      isSupportedCodeBuddyHost('CodeBuddy') === true &&
      isSupportedCodeBuddyHost('') === true
    );

    // ── 9. Issue #12 5.1.0 防 401 根治专项回归 ──
    console.log('\n[测试 9/9] Issue #12 专项回归：认证域名分离 / ide-main 头 / 图灵盾空值不缓存 / 宿主独占活跃号刷新 / 切号 JSON 对齐与切前保票');
    const { getCodeBuddyAuthBaseUrl, getCodeBuddyBaseUrl } = require(path.join(ROOT, 'out', 'constants.js'));
    const { CheckinService } = require(path.join(ROOT, 'out', 'checkinService.js'));

    // 9a. 认证域与业务域分离 + ide-main 头 + 图灵盾冷启动空结果不缓存 + loginAndSave 拉取 accounts + onTokenRefreshed 回调
    check(
      '#12 认证域名分离：CN 认证走 copilot.tencent.com、业务留 www.codebuddy.cn，Intl/WorkBuddy 各自精确路由',
      getCodeBuddyAuthBaseUrl() === 'https://copilot.tencent.com' &&
      getCodeBuddyAuthBaseUrl('www.codebuddy.cn') === 'https://copilot.tencent.com' &&
      getCodeBuddyAuthBaseUrl('www.workbuddy.cn') === 'https://www.workbuddy.cn' &&
      getCodeBuddyAuthBaseUrl('www.codebuddy.ai') === 'https://www.codebuddy.ai' &&
      getCodeBuddyAuthBaseUrl('intl') === 'https://www.codebuddy.ai' &&
      getCodeBuddyBaseUrl('copilot.tencent.com') === 'https://www.codebuddy.cn',
      JSON.stringify({
        defAuth: getCodeBuddyAuthBaseUrl(),
        cnAuth: getCodeBuddyAuthBaseUrl('www.codebuddy.cn'),
        wbAuth: getCodeBuddyAuthBaseUrl('www.workbuddy.cn'),
        intlAuth: getCodeBuddyAuthBaseUrl('intl'),
        bizCn: getCodeBuddyBaseUrl('copilot.tencent.com')
      })
    );

    let pollAttempt = 0;
    let dtCalls = 0;
    let lastRefreshSrcHeader = '';
    const seenTokenDeviceTokens = [];
    const uid12 = 'aaaa1212-1212-4212-8212-121212121212';
    const srv12 = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.startsWith('/v2/plugin/auth/state')) {
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { state: 'st-12', authUrl: 'https://example.test/login' } }));
      } else if (req.url.startsWith('/v2/plugin/auth/token/refresh')) {
        lastRefreshSrcHeader = String(req.headers['x-auth-refresh-source'] || '');
        res.end(JSON.stringify({
          code: 0, msg: 'ok',
          data: {
            accessToken: makeJwt(uid12, Math.floor(Date.now() / 1000) + 10, Math.floor(Date.now() / 1000) + 7200, 'at-12-ref'),
            refreshToken: makeJwt(uid12, Math.floor(Date.now() / 1000) + 10, Math.floor(Date.now() / 1000) + 86400 * 30, 'rt-12-ref'),
            expiresIn: 7200, refreshExpiresIn: 86400 * 30
          }
        }));
      } else if (req.url.startsWith('/v2/plugin/auth/token')) {
        pollAttempt++;
        seenTokenDeviceTokens.push(req.headers['x-device-token'] || '');
        if (pollAttempt === 1) {
          res.end(JSON.stringify({ code: 11217, msg: 'waiting' }));
        } else {
          res.end(JSON.stringify({
            code: 0, msg: 'ok',
            data: {
              accessToken: makeJwt(uid12, Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000) + 3600, 'at-12-init'),
              refreshToken: makeJwt(uid12, Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000) + 86400 * 30, 'rt-12-init'),
              expiresIn: 3600, refreshExpiresIn: 86400 * 30, domain: 'copilot.tencent.com'
            }
          }));
        }
      } else if (req.url.startsWith('/v2/plugin/login/account')) {
        res.end(JSON.stringify({
          code: 0, msg: 'ok',
          data: { uid: uid12, nickname: '测试12', phoneNumber: '13800000012', uin: '100012', idp: 'wechat', oneidAccountId: 'oid-12', type: 'personal' }
        }));
      } else if (req.url.startsWith('/v2/plugin/accounts')) {
        res.end(JSON.stringify({
          code: 0, msg: 'ok',
          data: {
            accounts: [
              { id: uid12, uid: uid12, nickname: '测试12', type: 'personal', pluginEnabled: true },
              { id: uid12, uid: uid12, nickname: '测试12-企业', enterpriseId: 'ent-12', enterpriseName: 'TestEnt', type: 'enterprise', pluginEnabled: true }
            ]
          }
        }));
      } else {
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: {} }));
      }
    });
    await new Promise((resolve) => srv12.listen(0, '127.0.0.1', resolve));
    const port12 = srv12.address().port;
    const pool12 = new AccountStore(undefined, path.join(tmpDir, 'pool-12.json'));
    let onRefreshedUid = '';
    try {
      const oauth12 = new OAuthService(`http://127.0.0.1:${port12}`, {
        rejectedStorePath: path.join(tmpDir, 'rej-12.json'),
        deviceTokenProvider: async () => {
          dtCalls++;
          // 第 1 次模拟冷启动未就绪返回空对象，绝不能被缓存；第 2 次返回真实 X-Device-Token
          return dtCalls === 1 ? {} : { 'X-Device-Token': `dt-ready-${dtCalls}` };
        },
        onTokenRefreshed: async (acc) => { onRefreshedUid = acc.uid; }
      });
      const logged = await oauth12.loginAndSave(pool12, { timeoutMs: 5000 });
      await oauth12.refreshAccountWithLock(logged, pool12, { skipHostSync: true });
      check(
        '#12 OAuth: 图灵盾空值不缓存并自动重试、刷新带 ide-main、登录落盘 accounts/refreshExpiresAt 并触发 onTokenRefreshed',
        seenTokenDeviceTokens[0] === '' &&
        seenTokenDeviceTokens[1] === 'dt-ready-2' &&
        lastRefreshSrcHeader === 'ide-main' &&
        Array.isArray(logged.authRaw?.accounts) && logged.authRaw.accounts.length === 2 &&
        Number(logged.authRaw?.refreshExpiresAt || 0) > Date.now() &&
        Number(logged.authRaw?.lastRefreshTime || 0) > 0 &&
        onRefreshedUid === uid12,
        JSON.stringify({
          seenTokenDeviceTokens,
          lastRefreshSrcHeader,
          accountsLen: logged.authRaw?.accounts?.length,
          refreshExpiresAt: logged.authRaw?.refreshExpiresAt,
          onRefreshedUid
        })
      );
    } finally {
      srv12.close();
      pool12.dispose();
    }

    // 9b. 宿主独占活跃账号刷新权（desktop_owns_session）+ 401 优先采纳宿主新票（adopt_newer_login）
    const ownDir = path.join(tmpDir, 'host-owned-12');
    fs.mkdirSync(ownDir, { recursive: true });
    const ownStorage = path.join(ownDir, 'storage.json');
    const ownSyncFile = path.join(ownDir, 'byok-token-sync.json');
    const ownSharedDir = path.join(ownDir, 'shared');
    fs.mkdirSync(ownSharedDir, { recursive: true });
    const uidActive = 'bbbb1212-1212-4212-8212-111111111111';
    const uidIdle = 'cccc1212-1212-4212-8212-222222222222';
    fs.writeFileSync(ownStorage, JSON.stringify({ 'genie.userId': uidActive }), 'utf8');
    const hostOpts = { hostRunning: true, storageJsonPath: ownStorage, syncFilePath: ownSyncFile, sharedAuthDir: ownSharedDir };

    const refreshedUids = [];
    const ownPool = new AccountStore(undefined, path.join(ownDir, 'pool.json'));
    const baseSec = Math.floor(Date.now() / 1000) - 600;
    const activeOldAt = makeJwt(uidActive, baseSec, baseSec + 900, 'at-act-old');
    const activeOldRt = makeJwt(uidActive, baseSec, baseSec + 86400 * 30, 'rt-act-old');
    const activeNewAt = makeJwt(uidActive, baseSec + 500, baseSec + 7200, 'at-act-new');
    const activeNewRt = makeJwt(uidActive, baseSec + 500, baseSec + 86400 * 30, 'rt-act-new');
    const idleOldAt = makeJwt(uidIdle, baseSec, baseSec + 900, 'at-idle-old');
    const idleOldRt = makeJwt(uidIdle, baseSec, baseSec + 86400 * 30, 'rt-idle-old');

    let probe401Once = true;
    const probeSrv = http.createServer((req, res) => {
      const auth = String(req.headers.authorization || '');
      if (auth === `Bearer ${activeOldAt}` && probe401Once) {
        probe401Once = false;
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 401, msg: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, msg: 'ok', data: {} }));
    });
    await new Promise((resolve) => probeSrv.listen(0, '127.0.0.1', resolve));
    const probePort = probeSrv.address().port;
    try {
      const activeAcc = {
        id: 'acc-active-12', uid: uidActive, email: 'act@t.cn', nickname: '活跃号',
        accessToken: activeOldAt, refreshToken: activeOldRt, tokenType: 'Bearer',
        expiresAt: Date.now() + 120_000, domain: `http://127.0.0.1:${probePort}`, status: 'active', createdAt: 1, lastUsed: 2
      };
      const idleAcc = {
        id: 'acc-idle-12', uid: uidIdle, email: 'idle@t.cn', nickname: '备选号',
        accessToken: idleOldAt, refreshToken: idleOldRt, tokenType: 'Bearer',
        expiresAt: Date.now() + 120_000, domain: `http://127.0.0.1:${probePort}`, status: 'idle', createdAt: 1, lastUsed: 1
      };
      await ownPool.upsert(activeAcc);
      await ownPool.upsert(idleAcc);
      const mockOAuthOwn = {
        isRefreshTokenRejected: () => false,
        refreshAccountWithLock: async (acc) => {
          refreshedUids.push(acc.uid);
          return { accessToken: `${acc.uid}-ref-at`, refreshToken: `${acc.uid}-ref-rt`, expiresIn: 7200 };
        },
        refreshAccessToken: async () => {
          refreshedUids.push('direct');
          return { accessToken: 'direct-at', refreshToken: 'direct-rt', expiresIn: 7200 };
        }
      };
      const autoOwn = new AutoSwitcher(ownPool, new SeamlessSwitcher(), mockOAuthOwn, { hostOwnershipOptions: hostOpts });
      const ciOwn = new CheckinService(`http://127.0.0.1:${probePort}`, mockOAuthOwn);

      const isActOwned = hts.isHostOwnedActiveAccount(activeAcc, hostOpts);
      const isIdleOwned = hts.isHostOwnedActiveAccount(idleAcc, hostOpts);
      await autoOwn.runHealthCycle(); // 必须跳过 activeAcc，仅刷新 idleAcc
      const ciPreSkip = await ciOwn.tryRefreshAccountToken(activeAcc, ownPool, { reason: 'pre_expiry', hostOwnershipOptions: hostOpts });

      // 模拟宿主此时已把新令牌落盘到 byok-token-sync.json
      fs.writeFileSync(ownSyncFile, JSON.stringify({
        uid: uidActive, accessToken: activeNewAt, refreshToken: activeNewRt,
        expiresAt: (baseSec + 7200) * 1000, lastRefreshTime: Date.now(), domain: 'copilot.tencent.com'
      }), 'utf8');
      const adoptedByCi = await ciOwn.tryRefreshAccountToken({ ...activeAcc }, ownPool, { reason: 'unauthorized', hostOwnershipOptions: hostOpts });
      // 重置池内旧票，测试 AutoSwitcher.probeAccount 遇 401 先采纳宿主新票再重试
      await ownPool.upsert({ ...activeAcc, accessToken: activeOldAt, refreshToken: activeOldRt });
      const probeRes = await autoOwn.probeAccount({ ...activeAcc, accessToken: activeOldAt, refreshToken: activeOldRt });

      check(
        '#12 宿主独占活跃账号：预刷新跳过活跃号仅刷备选号，401 优先采纳宿主新票（0 次网络换票）',
        isActOwned === true &&
        isIdleOwned === false &&
        refreshedUids.length === 1 && refreshedUids[0] === uidIdle &&
        ciPreSkip === null &&
        adoptedByCi?.accessToken === activeNewAt &&
        probeRes.valid === true && probeRes.reason === 'adopted_host_token',
        JSON.stringify({ isActOwned, isIdleOwned, refreshedUids, ciPreSkip, adoptedOk: adoptedByCi?.accessToken === activeNewAt, probeRes })
      );
    } finally {
      probeSrv.close();
      ownPool.dispose();
    }

    // 9c. writeSwitchCommand 对齐 5.1.0 会话结构 + V5_R12 __byokApplySwitch 切前保存旧号最新令牌（preserve_before_switch）
    const sw12 = new SeamlessSwitcher();
    const cnCmdPath = path.join(tmpDir, 'switch-cn-12.json');
    const intlCmdPath = path.join(tmpDir, 'switch-intl-12.json');
    const now12 = Date.now();
    await sw12.writeSwitchCommand({
      id: 'acc-cn-12', uid: uid12, email: '13800000012', nickname: '测试12',
      accessToken: 'at-cn-12', refreshToken: 'rt-cn-12', tokenType: 'Bearer',
      expiresAt: now12 + 3600_000, domain: 'copilot.tencent.com', status: 'idle', createdAt: 1, lastUsed: 1,
      profileRaw: { uid: uid12, uin: '100012', idp: 'wechat', oneidAccountId: 'oid-12', pluginEnabled: true },
      authRaw: {
        expiresAt: now12 + 3600_000, refreshExpiresIn: 2592000, refreshExpiresAt: now12 + 2592000_000,
        lastRefreshTime: now12 - 120_000, scope: 'openid offline_access',
        accounts: [
          { id: uid12, uid: uid12, nickname: '测试12', type: 'personal', pluginEnabled: true },
          { id: uid12, uid: uid12, nickname: '测试12-企业', enterpriseId: 'ent-12', type: 'enterprise', pluginEnabled: true }
        ]
      }
    }, cnCmdPath);
    await sw12.writeSwitchCommand({
      id: 'acc-intl-12', uid: 'dddd1212-1212-4212-8212-333333333333', email: 'intl@t.ai', nickname: 'Intl',
      accessToken: 'at-intl', refreshToken: 'rt-intl', tokenType: 'Bearer',
      expiresAt: now12 + 1800_000, domain: 'www.codebuddy.ai', status: 'idle', createdAt: 1, lastUsed: 1,
      // 故意塞入不同 UID 的脏 profileRaw，必须被隔离不泄漏
      profileRaw: { uid: 'other-uid', uin: 'dirty-uin', enterpriseId: 'dirty-ent' }
    }, intlCmdPath);
    const cnCmd = JSON.parse(fs.readFileSync(cnCmdPath, 'utf8'));
    const intlCmd = JSON.parse(fs.readFileSync(intlCmdPath, 'utf8'));

    // 验证 V5_R12 __byokApplySwitch 在切出账号 A 时主动把 A 的内存最新令牌回推到 byok-token-sync.json
    const r12SyncDir = path.join(tmpDir, 'r12-preserve-appdata');
    fs.mkdirSync(path.join(r12SyncDir, 'CodeBuddy CN'), { recursive: true });
    let r12Preserved = null;
    const r12Sandbox = {
      globalThis: {}, Date, Math, Buffer, console, Promise, Map, Array, Set, Number, String, Boolean, JSON, Object, RegExp,
      process: { platform: 'win32', env: { APPDATA: r12SyncDir, LOCALAPPDATA: r12SyncDir } }
    };
    r12Sandbox.globalThis = r12Sandbox;
    r12Sandbox.__byokFs = fs;
    r12Sandbox.__byokPath = path;
    vm.runInNewContext(`
      class HostR12 {
        constructor() {
          this.logService = { info(){} };
          this.storageService = { store(){}, remove(){} };
          this._onDidChangeSession = { fire(){} };
          this.currentSession = {
            account: { uid: 'uid-prev-12', enterpriseId: '' },
            auth: { accessToken: 'at-prev-live', refreshToken: 'rt-prev-live', expiresAt: ${now12 + 7200_000}, refreshExpiresAt: ${now12 + 86400_000}, refreshExpiresIn: 86400, lastRefreshTime: ${now12 - 5000}, domain: 'copilot.tencent.com' }
          };
        }
        async storeSession() {}
        scheduleRefresh() {}
        ${PATCH_V5.WATCHER_METHODS}
      }
      globalThis.__HostR12 = HostR12;
    `, r12Sandbox);
    const hostR12 = new r12Sandbox.__HostR12();
    hostR12.__byokApplySwitch({
      account: { uid: 'uid-next-12', enterpriseId: '' },
      auth: { accessToken: 'at-next', refreshToken: 'rt-next', domain: 'copilot.tencent.com' }
    }, 123456);
    const r12SyncFile = path.join(r12SyncDir, 'CodeBuddy CN', 'byok-token-sync.json');
    if (fs.existsSync(r12SyncFile)) r12Preserved = JSON.parse(fs.readFileSync(r12SyncFile, 'utf8'));

    check(
      '#12 切号 JSON 对齐 5.1.0（genie-ide-cn/-intl、真实 expiresIn/refreshExpiresAt/lastRefreshTime、profileRaw 安全合并、完整 accounts）且 V5_R12 切前回收旧号令牌',
      cnCmd.session.id === 'Tencent-Cloud.genie-ide-cn' &&
      intlCmd.session.id === 'Tencent-Cloud.genie-ide-intl' &&
      cnCmd.session.auth.expiresIn > 3500 && cnCmd.session.auth.expiresIn <= 3600 &&
      cnCmd.session.auth.refreshExpiresAt === now12 + 2592000_000 &&
      cnCmd.session.auth.lastRefreshTime === now12 - 120_000 &&
      cnCmd.session.auth.scope === 'openid offline_access' &&
      cnCmd.session.account.uin === '100012' && cnCmd.session.account.idp === 'wechat' &&
      cnCmd.session.accounts.length === 2 && cnCmd.session.accounts[0].lastLogin === true && cnCmd.session.accounts[1].lastLogin === false &&
      !intlCmd.session.account.uin && !intlCmd.session.account.enterpriseId &&
      r12Preserved?.uid === 'uid-prev-12' && r12Preserved?.refreshToken === 'rt-prev-live' && r12Preserved?.refreshExpiresAt === now12 + 86400_000,
      JSON.stringify({
        cnId: cnCmd.session.id,
        intlId: intlCmd.session.id,
        expiresIn: cnCmd.session.auth.expiresIn,
        refreshExpiresAt: cnCmd.session.auth.refreshExpiresAt,
        lastRefreshTime: cnCmd.session.auth.lastRefreshTime,
        accounts: cnCmd.session.accounts,
        intlAccount: intlCmd.session.account,
        r12Preserved
      })
    );
  } finally {
    if (prevMasterEnv === undefined) delete process.env.BUDDYRELAY_MASTER_KEY_FILE;
    else process.env.BUDDYRELAY_MASTER_KEY_FILE = prevMasterEnv;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  console.log(`\n=== 结果: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) {
    failures.forEach((f) => console.error(`  - ${f.title}${f.detail ? ' — ' + f.detail : ''}`));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('测试异常:', err);
  process.exit(1);
});
