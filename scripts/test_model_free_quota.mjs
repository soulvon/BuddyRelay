#!/usr/bin/env node
/**
 * 模型免费额度进度同步、多源目录发现与新旧版本兼容回归套件（纯本地沙盒，零外网依赖）
 * 覆盖：
 *  1. /v2/chat/rate-limit/progress 协议解析、边界分级 (exhausted/low/normal/unused) 与畸形响应抛错
 *  2. 多源模型目录发现 (cloud-product-cache + product.json + 历史表 + 保底种子) 与自定义模型过滤
 *  3. 新旧状态融合 (byUid 6004 + quotaByUid API)、同周期保护、shared_models 同池去重、同 UID 企业/个人隔离
 *  4. 旧版 cooldown-events.json 向下兼容读写与过期自动清理
 *  5. 本地 127.0.0.1 HTTP 桩端到端：>20 模型分批、401 自动 refreshToken 重试、404 兼容不毁旧冷却、500 不覆盖缓存、10s 去重
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { PATHS } = require(path.join(ROOT, 'out', 'constants.js'));
const { loadCooldownEvents } = require(path.join(ROOT, 'out', 'cooldownLogWatcher.js'));
const mq = require(path.join(ROOT, 'out', 'modelQuotaService.js'));

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    failures.push({ name, detail });
    console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function mustThrow(fn) {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

async function startMockServer(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
      handler(req, res, body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function main() {
  console.log('=== 模型免费额度进度与新旧兼容回归测试 ===\n');

  const now = 1_800_000_000_000;
  const futureResetSec = Math.floor((now + 19.5 * 3600 * 1000) / 1000);
  const futureResetMs = futureResetSec * 1000;

  // ── [1] 协议解析与分级 ──
  console.log('[1/5] 协议解析与分级边界');
  const lowSnap = mq.parseModelQuotaItem({ model: 'deepseek-v4.1-flash', percent: 80, reset_at: futureResetSec }, now);
  check(
    'percent=80 换算为 remainPercent=20、status=low 且秒级 reset_at 转毫秒',
    Boolean(lowSnap && lowSnap.remainPercent === 20 && lowSnap.status === 'low' && lowSnap.resetAt === futureResetMs && !lowSnap.exhausted),
    JSON.stringify(lowSnap)
  );
  const normalSnap = mq.parseModelQuotaItem({ model: 'glm-5.3', percent: 3, reset_at: futureResetSec }, now);
  check(
    'percent=3 换算为 remainPercent=97、status=normal',
    Boolean(normalSnap && normalSnap.remainPercent === 97 && normalSnap.status === 'normal'),
    JSON.stringify(normalSnap)
  );
  const exhaustedSnap = mq.parseModelQuotaItem({ model: 'hy4free', percent: 100, reset_at: futureResetSec }, now);
  check(
    'percent=100 换算为 remainPercent=0、exhausted=true、status=exhausted',
    Boolean(exhaustedSnap && exhaustedSnap.remainPercent === 0 && exhaustedSnap.exhausted && exhaustedSnap.status === 'exhausted'),
    JSON.stringify(exhaustedSnap)
  );
  const unusedSnap = mq.parseModelQuotaItem({ model: 'hy4flash-free', percent: 0, reset_at: futureResetSec }, now);
  check(
    'percent=0 即使带 reset_at 也判定为 unused (满额不干扰卡片)',
    Boolean(unusedSnap && unusedSnap.remainPercent === 100 && unusedSnap.status === 'unused'),
    JSON.stringify(unusedSnap)
  );
  check(
    'Go 后端空批次返回 {"code":0,"data":{"models":null}} 解析为合法空数组',
    (() => {
      const parsed = mq.parseModelQuotaResponse(['deepseek-v4.1-flash'], { code: 0, msg: 'OK', data: { models: null } }, now);
      return Array.isArray(parsed) && parsed.length === 0;
    })()
  );
  check(
    '服务端返回 code!=0 或缺 models 字段/类型非法必须抛错而非假装空列表',
    mustThrow(() => mq.parseModelQuotaResponse(['deepseek-v4.1-flash'], { code: 500, msg: 'err' }, now)) &&
      mustThrow(() => mq.parseModelQuotaResponse(['deepseek-v4.1-flash'], { code: 0, data: {} }, now)) &&
      mustThrow(() => mq.parseModelQuotaResponse(['deepseek-v4.1-flash'], { code: 0, data: { models: 'bad' } }, now))
  );

  // ── [2] 多源模型目录发现 ──
  console.log('\n[2/5] 多源模型目录发现');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddyrelay-model-quota-'));
  const origCooldownFile = PATHS.COOLDOWN_EVENTS_FILE;
  try {
    PATHS.COOLDOWN_EVENTS_FILE = path.join(tmpDir, 'cooldown-events.json');
    const cacheDir = path.join(tmpDir, 'cloud-product-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(
      path.join(cacheDir, 'online.json'),
      JSON.stringify({
        version: 1,
        data: {
          productFeaturesConfig: {
            ModelRateLimitCap: {
              lines: [{ freeId: 'promo-cap-free', paidId: 'promo-cap-paid', displayName: 'Promo Cap Free', allowPaidSwitch: true }]
            }
          },
          modelPromotions: [
            {
              id: 'promo-free-1', enabled: true,
              badge: { label: '限时免费' }, discount: { factor: 0 },
              modelIds: ['promo-free-2']
            }
          ],
          models: [
            { id: 'auto', name: 'Auto', vendor: 'v' },
            { id: 'custom-local:my-llm', name: 'My LLM', vendor: 'user' },
            { id: 'configurable-one', name: 'Custom', configurable: true },
            { id: 'kling-video-v3', name: 'Kling Video', tags: ['text-to-video'] },
            { id: 'codewise-rewrite', name: 'codewise-rewrite', vendor: 'tencent' },
            { id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash', vendor: 'f' },
            { id: 'new-free-model-x', name: 'New Free X', vendor: 'f' }
          ]
        }
      }),
      'utf8'
    );
    const prodPath = path.join(tmpDir, 'product.json');
    fs.writeFileSync(
      prodPath,
      JSON.stringify({
        models: [
          { id: 'hy4-preview', name: 'Hy4 preview', vendor: 'f' },
          { id: 'glm-5.3', name: 'GLM-5.3', vendor: 'e' }
        ]
      }),
      'utf8'
    );

    const catalog = mq.discoverModelCatalog({
      productCacheDir: cacheDir,
      productJsonPaths: [prodPath],
      extraModelNames: { 'legacy-free-1': 'Legacy Free 1' }
    });
    check(
      '目录置顶采集 ModelRateLimitCap/限免活动模型，合并多源并过滤 auto/user/custom-local/生图生视频/内部辅助模型',
      catalog.modelIds[0] === 'promo-cap-free' &&
        catalog.modelIds.slice(0, 3).includes('promo-free-2') &&
        catalog.modelIds.includes('new-free-model-x') &&
        catalog.modelIds.includes('hy4-preview') &&
        catalog.modelIds.includes('legacy-free-1') &&
        catalog.modelIds.includes('hy4flash-free') &&
        !catalog.modelIds.includes('auto') &&
        !catalog.modelIds.includes('custom-local:my-llm') &&
        !catalog.modelIds.includes('configurable-one') &&
        !catalog.modelIds.includes('kling-video-v3') &&
        !catalog.modelIds.includes('codewise-rewrite') &&
        catalog.modelNames['promo-cap-free'] === 'Promo Cap Free' &&
        catalog.modelNames['new-free-model-x'] === 'New Free X' &&
        catalog.modelNames['hy4-preview'] === 'Hy4 preview',
      JSON.stringify(catalog)
    );

    // ── [3] 状态融合、同周期保护、shared_models 去重与企业隔离 ──
    console.log('\n[3/5] 融合优先级、同池去重与同 UID 企业隔离');
    const uid = '11111111-2222-3333-4444-555555555555';
    const mixedFile = {
      byUid: {
        [uid]: {
          // 刚被 6004 锁住，同周期内即使 API 滞后报 10% 也不得覆盖限流态
          'deepseek-v4.1-flash': { modelId: 'deepseek-v4.1-flash', hitAt: now - 30_000, resetAt: futureResetMs, requestId: 'req-a' },
          // 已跨入新周期（API resetAt 晚了 10 小时且 remain=80%）
          'glm-5.3': { modelId: 'glm-5.3', hitAt: now - 3600_000, resetAt: futureResetMs, requestId: 'req-b' }
        }
      },
      quotaByUid: {
        [uid]: {
          'deepseek-v4.1-flash': {
            modelId: 'deepseek-v4.1-flash', usedPercent: 90, remainPercent: 10,
            resetAt: futureResetMs + 30_000, exhausted: false, status: 'low', updatedAt: now - 10_000
          },
          'glm-5.3': {
            modelId: 'glm-5.3', usedPercent: 20, remainPercent: 80,
            resetAt: futureResetMs + 10 * 3600_000, exhausted: false, status: 'normal', updatedAt: now
          },
          // 同池共享模型：hy4-preview 与 hy4-preview-exp 共享同一额度，应去重只留 1 条
          'hy4-preview': {
            modelId: 'hy4-preview', usedPercent: 85, remainPercent: 15,
            resetAt: futureResetMs, exhausted: false, status: 'low',
            sharedModels: ['hy4-preview-exp'], updatedAt: now
          },
          'hy4-preview-exp': {
            modelId: 'hy4-preview-exp', usedPercent: 85, remainPercent: 15,
            resetAt: futureResetMs, exhausted: false, status: 'low',
            sharedModels: ['hy4-preview'], updatedAt: now
          },
          // 满额 unused 不应出现在展示列表
          'kimi-k3-2': {
            modelId: 'kimi-k3-2', usedPercent: 0, remainPercent: 100,
            resetAt: 0, exhausted: false, status: 'unused', updatedAt: now
          }
        },
        [`${uid}:ent-acme`]: {
          'step-5-preview': {
            modelId: 'step-5-preview', usedPercent: 50, remainPercent: 50,
            resetAt: futureResetMs, exhausted: false, status: 'normal', updatedAt: now
          }
        }
      },
      seenRequestIds: ['req-a', 'req-b'],
      updatedAt: now,
      modelNames: {
        'deepseek-v4.1-flash': 'Deepseek-V4.1-Flash',
        'glm-5.3': 'GLM-5.3',
        'hy4-preview': 'Hy4 preview',
        'step-5-preview': 'Step-5-Preview'
      }
    };

    const resolvedPersonal = mq.resolveAccountModelStatuses(mixedFile, uid, now);
    check(
      '同周期 6004 优先于滞后 API，新周期按 API 恢复，shared_models 去重且按 exhausted>low>normal 排序',
      resolvedPersonal.length === 3 &&
        resolvedPersonal[0].modelId === 'deepseek-v4.1-flash' && resolvedPersonal[0].status === 'exhausted' &&
        resolvedPersonal[1].modelId === 'hy4-preview' && resolvedPersonal[1].status === 'low' && resolvedPersonal[1].remainPercent === 15 &&
        resolvedPersonal[2].modelId === 'glm-5.3' && resolvedPersonal[2].status === 'normal' && resolvedPersonal[2].remainPercent === 80,
      JSON.stringify(resolvedPersonal)
    );
    const resolvedEnt = mq.resolveAccountModelStatuses(mixedFile, uid, now, 'ent-acme');
    check(
      '同 UID 企业账号与个人账号模型额度严格隔离',
      resolvedEnt.length === 1 && resolvedEnt[0].modelId === 'step-5-preview',
      JSON.stringify(resolvedEnt)
    );
    const trackedPersonal = mq.resolveAccountTrackedFreeModels(mixedFile, uid, now);
    check(
      'resolveAccountTrackedFreeModels 返回全部每日限免模型（含满额 unused）并按 sharedModels 去重',
      trackedPersonal.length === 4 &&
        trackedPersonal.some((m) => m.modelId === 'kimi-k3-2' && m.status === 'unused' && m.remainPercent === 100) &&
        trackedPersonal.filter((m) => m.displayName === 'Hy4 preview').length === 1,
      JSON.stringify(trackedPersonal)
    );

    // ── [4] 旧版 cooldown-events.json 向下兼容 ──
    console.log('\n[4/5] 旧版 cooldown-events.json 向下兼容');
    fs.writeFileSync(
      PATHS.COOLDOWN_EVENTS_FILE,
      JSON.stringify({
        byUid: {
          [uid]: {
            'deepseek-v4.1-flash': { modelId: 'deepseek-v4.1-flash', hitAt: now - 1000, resetAt: Date.now() + 3600_000, requestId: 'legacy-req' }
          }
        },
        seenRequestIds: ['legacy-req'],
        updatedAt: Date.now(),
        modelNames: { 'deepseek-v4.1-flash': 'Deepseek-V4.1-Flash' }
      }),
      'utf8'
    );
    const legacyLoaded = loadCooldownEvents();
    const legacyStatuses = mq.resolveAccountModelStatuses(legacyLoaded, uid, Date.now());
    check(
      '无 quotaByUid 字段的旧版文件无报错加载并正确渲染旧 6004 记录',
      legacyStatuses.length === 1 && legacyStatuses[0].status === 'exhausted' && legacyStatuses[0].displayName === 'Deepseek-V4.1-Flash',
      JSON.stringify(legacyStatuses)
    );

    // ── [5] 本地 HTTP 桩端到端：分批 / 401 续期 / 404 兼容 / 500 保缓存 / 10s 去重 ──
    console.log('\n[5/5] 本地 127.0.0.1 HTTP 桩端到端实测');
    let mode = 'ok';
    let calls = [];
    const mockResetSec = Math.floor((Date.now() + 18 * 3600_000) / 1000);
    const { server, baseUrl } = await startMockServer((req, res, body) => {
      calls.push({ url: req.url, auth: req.headers.authorization, modelsCount: body?.models?.length || 0 });
      if (mode === '401_then_ok' && req.headers.authorization === 'Bearer expired-tok') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 401, msg: 'token expired' }));
        return;
      }
      if (mode === '404') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 404, msg: 'not found' }));
        return;
      }
      if (mode === '500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 500, msg: 'internal error' }));
        return;
      }
      if (mode === 'null_second_batch') {
        const hit = Array.isArray(body?.models) && body.models.includes('deepseek-v4.1-flash')
          ? [{ model: 'deepseek-v4.1-flash', percent: 25, reset_at: mockResetSec }]
          : null;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'OK', data: { models: hit } }));
        return;
      }
      const returned = [];
      if (Array.isArray(body?.models) && body.models.includes('deepseek-v4.1-flash')) {
        returned.push({ model: 'deepseek-v4.1-flash', percent: 80, reset_at: mockResetSec });
      }
      if (Array.isArray(body?.models) && body.models.includes('model-extra-21')) {
        returned.push({ model: 'model-extra-21', percent: 15, reset_at: mockResetSec });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, msg: 'OK', data: { models: returned } }));
    });

    try {
      // 准备 25 个模型触发分批 (>=2 批，每批 <=20)
      const bigCacheDir = path.join(tmpDir, 'big-cache');
      fs.mkdirSync(bigCacheDir, { recursive: true });
      const bigModels = Array.from({ length: 25 }, (_, i) => ({
        id: i === 0 ? 'deepseek-v4.1-flash' : `model-extra-${i + 1}`,
        name: i === 0 ? 'Deepseek-V4.1-Flash' : `Model Extra ${i + 1}`,
        vendor: 'f'
      }));
      fs.writeFileSync(path.join(bigCacheDir, 'c.json'), JSON.stringify({ version: 1, data: { models: bigModels } }), 'utf8');

      let refreshCalls = 0;
      const fakeCheckin = {
        async tryRefreshAccountToken(acc) {
          refreshCalls++;
          return { ...acc, accessToken: 'fresh-tok', expiresAt: Date.now() + 7200_000 };
        }
      };

      const svc = new mq.ModelQuotaService({
        baseUrl,
        checkinService: fakeCheckin,
        productCacheDir: bigCacheDir,
        productJsonPaths: [],
        dedupMs: 10_000
      });

      const acc = {
        id: 'acc-test-1',
        uid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        email: 'tester@example.com',
        nickname: 'Tester',
        accessToken: 'expired-tok',
        refreshToken: 'rt-1',
        expiresAt: Date.now() + 3600_000,
        domain: 'www.codebuddy.cn',
        status: 'active'
      };

      // 场景 A: 401 自动续期 + 2 批分片请求
      mode = '401_then_ok';
      calls = [];
      const r1 = await svc.syncAccount(acc);
      check(
        '401 自动续期并完成多批 (<=20/批) 拉取落盘',
        r1.ok &&
          refreshCalls === 1 &&
          calls.every((c) => c.modelsCount <= 20) &&
          calls.filter((c) => c.auth === 'Bearer fresh-tok').length >= 2 &&
          r1.items.some((i) => i.modelId === 'deepseek-v4.1-flash' && i.remainPercent === 20) &&
          r1.items.some((i) => i.modelId === 'model-extra-21' && i.remainPercent === 85),
        JSON.stringify({ r1, refreshCalls, calls })
      );

      // 场景 B: 10s 去重生效，force=true 可绕过
      const beforeDedupCalls = calls.length;
      await svc.syncAccount({ ...acc, accessToken: 'fresh-tok' });
      const afterDedupCalls = calls.length;
      await svc.syncAccount({ ...acc, accessToken: 'fresh-tok' }, undefined, { force: true });
      const afterForceCalls = calls.length;
      check(
        '同账号 10s 内普通同步命中去重缓存，force=true 正常发请求',
        afterDedupCalls === beforeDedupCalls && afterForceCalls > afterDedupCalls,
        `before=${beforeDedupCalls} dedup=${afterDedupCalls} force=${afterForceCalls}`
      );

      // 场景 B2: 多批中某批返回 data.models=null（Go nil slice）时整次同步仍成功且不丢已拉取项
      mode = 'null_second_batch';
      const rNullBatch = await svc.syncAccount({ ...acc, accessToken: 'fresh-tok' }, undefined, { force: true });
      const afterNull = loadCooldownEvents();
      const nullMeta = mq.resolveAccountModelQuotaMeta(afterNull, acc.uid);
      check(
        '部分批次返回 data.models=null 时整次同步成功，保留命中批次且 quotaMeta 无 error',
        rNullBatch.ok &&
          rNullBatch.items.length === 1 &&
          rNullBatch.items[0].modelId === 'deepseek-v4.1-flash' &&
          Boolean(nullMeta && !nullMeta.error),
        JSON.stringify({ rNullBatch, nullMeta })
      );

      // 场景 C: 500 报错绝不清空已有有效 quotaByUid
      mode = '500';
      const r500 = await svc.syncAccount({ ...acc, accessToken: 'fresh-tok' }, undefined, { force: true });
      const after500 = loadCooldownEvents();
      check(
        'HTTP 500 返回失败且绝不擦除已有有效免费额度快照',
        !r500.ok && Boolean(after500.quotaByUid?.[acc.uid]?.['deepseek-v4.1-flash']),
        JSON.stringify({ r500, kept: Boolean(after500.quotaByUid?.[acc.uid]?.['deepseek-v4.1-flash']) })
      );

      // 场景 D: 404 老版本/未开放接口标记 unsupported 且保留旧 6004 byUid
      mode = '404';
      const accLegacy = { ...acc, id: 'acc-legacy', uid, accessToken: 'fresh-tok' };
      const r404 = await svc.syncAccount(accLegacy, undefined, { force: true });
      const after404 = loadCooldownEvents();
      check(
        'HTTP 404 返回 unsupported=true 且完整保留旧版 6004 冷却记录',
        !r404.ok && r404.unsupported === true && Boolean(after404.byUid?.[uid]?.['deepseek-v4.1-flash']),
        JSON.stringify({ r404, kept6004: Boolean(after404.byUid?.[uid]?.['deepseek-v4.1-flash']) })
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    PATHS.COOLDOWN_EVENTS_FILE = origCooldownFile;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log(`\n模型免费额度进度与新旧兼容回归结果: ${passed} 通过, ${failed} 失败`);
  if (failed > 0) {
    failures.forEach((f) => console.error(`  - ${f.name}: ${f.detail}`));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('回归测试异常:', err);
  process.exit(1);
});
