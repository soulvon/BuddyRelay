#!/usr/bin/env node
/**
 * 重新授权轮询回归测试
 * 覆盖：
 *  1. 官方登录轮询待定码 11217（等待扫码）与 12151（账号资料未就绪）必须继续重试
 *  2. fetchAccountProfile 遇 12151 自动轮询直到拿到账号资料，遇到其它明确错误码立即抛错不重试
 *  3. loginAndSave 端到端：token 轮询 11217 → 成功；account 轮询 12151 → 成功，账号以 idle 写入
 */
import http from 'node:http';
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

async function main() {
  const state = { tokenCalls: 0, accountCalls: 0, accountHeaders: null, mode: 'pending' };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');
    if (u.pathname === '/v2/plugin/auth/state') {
      res.end(JSON.stringify({ code: 0, msg: 'OK', data: { state: 'st-test', authUrl: 'http://127.0.0.1/login?state=st-test' } }));
      return;
    }
    if (u.pathname === '/v2/plugin/auth/token') {
      state.tokenCalls++;
      if (state.mode === 'abnormal-token') { res.end(JSON.stringify({ code: 40001, msg: 'bad state' })); return; }
      if (state.mode === 'pending-token' && state.tokenCalls === 1) { res.end(JSON.stringify({ code: 12151, msg: 'wait' })); return; }
      if (state.tokenCalls === 1) { res.end(JSON.stringify({ code: 11217, msg: 'login ing...' })); return; }
      res.end(JSON.stringify({ code: 0, data: { accessToken: 'tok-new', refreshToken: 'ref-new', expiresIn: 7200 } }));
      return;
    }
    if (u.pathname === '/v2/plugin/login/account') {
      state.accountCalls++;
      state.accountHeaders = { ...req.headers };
      if (state.mode === 'abnormal-account') { res.end(JSON.stringify({ code: 11212, msg: 'license expired' })); return; }
      if (state.accountCalls === 1) { res.end(JSON.stringify({ code: 12151, msg: 'account not ready' })); return; }
      res.end(JSON.stringify({ code: 0, data: { uid: 'uid-test-1', nickname: '测试号', phoneNumber: '13800000001', type: 'personal' } }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const { OAuthService } = require(path.join(ROOT, 'out', 'oauthService.js'));
    const oauth = new OAuthService(baseUrl);

    const reset = (mode) => { state.tokenCalls = 0; state.accountCalls = 0; state.mode = mode; };

    console.log('\n[1/4] pollToken：11217 继续轮询，12151 也继续轮询');
    reset('pending-token');
    const td1 = await oauth.pollToken('st-test', { timeoutMs: 5000, intervalMs: 30, domain: baseUrl });
    check('token 轮询遇 12151 不抛错并重试到成功', td1.accessToken === 'tok-new' && state.tokenCalls === 2, `calls=${state.tokenCalls}`);

    console.log('\n[2/4] fetchAccountProfile：12151 重试到资料就绪');
    reset('pending-account');
    const p1 = await oauth.fetchAccountProfile('st-test', 'tok-new', baseUrl, { timeoutMs: 3000, intervalMs: 30 });
    check('account 轮询遇 12151 重试并取回 uid', p1.uid === 'uid-test-1' && state.accountCalls === 2, `calls=${state.accountCalls}`);
    check('account 请求携带 Bearer 与 X-No-User-Id 头', state.accountHeaders?.authorization === 'Bearer tok-new' && state.accountHeaders?.['x-no-user-id'] === 'true');

    console.log('\n[3/4] 明确错误码立即抛错不重试');
    reset('abnormal-account');
    let abn = '';
    try { await oauth.fetchAccountProfile('st-test', 'tok-new', baseUrl, { timeoutMs: 3000, intervalMs: 30 }); } catch (e) { abn = e.message; }
    check('account 返回 11212 立即抛错且只请求一次', Boolean(abn) && state.accountCalls === 1, `calls=${state.accountCalls}, msg=${abn.slice(0, 60)}`);
    reset('abnormal-token');
    let abn2 = '';
    try { await oauth.pollToken('st-test', { timeoutMs: 3000, intervalMs: 30, domain: baseUrl }); } catch (e) { abn2 = e.message; }
    check('token 返回 40001 立即抛错且只请求一次', Boolean(abn2) && state.tokenCalls === 1, `calls=${state.tokenCalls}, msg=${abn2.slice(0, 60)}`);

    console.log('\n[4/4] loginAndSave 端到端：11217 + 12151 后写入 idle 账号');
    reset('pending');
    const saved = [];
    const store = { upsert: async (acc) => { saved.push(acc); } };
    const acc = await oauth.loginAndSave(store, { domain: baseUrl, timeoutMs: 6000 });
    check('loginAndSave 返回新 token 与 idle 状态', acc.accessToken === 'tok-new' && acc.status === 'idle' && acc.uid === 'uid-test-1', JSON.stringify({ status: acc.status, uid: acc.uid }));
    check('token 轮询 2 次（11217 后成功）', state.tokenCalls === 2, `tokenCalls=${state.tokenCalls}`);
    check('account 轮询 2 次（12151 后成功）', state.accountCalls === 2, `accountCalls=${state.accountCalls}`);
    check('upsert 被调用一次且写入新 token', saved.length === 1 && saved[0].accessToken === 'tok-new' && saved[0].refreshToken === 'ref-new');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    for (const f of failures) console.log(`  FAIL: ${f.title}${f.detail ? ' — ' + f.detail : ''}`);
    process.exit(1);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
