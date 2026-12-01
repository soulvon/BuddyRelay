#!/usr/bin/env node
/**
 * 今日统计与资源包周期重置精准对账回归测试（纯本地沙盒，零外网依赖）
 * 覆盖：
 *  1. parsePackTimeMs 解析毫秒/秒/无时区 UTC+8 字符串/ISO 带时区/非法输入
 *  2. calculatePackDailyGrant：月初 1 号基础体验包 CycleStartTime 重置(+500) + 签到(+100) = 600
 *  3. 1 号首次注册体验包（CreateTime 与 CycleStartTime 同在当日）绝不双重计数
 *  4. Pro 订阅包非 1 号周期续期（如 15 号）精确计入实际月额度，不再依赖硬编码 1 号 × 500
 *  5. fetchOfficialDaily 分页拉取 >100 个资源包（今日包落在第 2 页不漏计）
 *  6. 顶栏汇总 getDailySummary(enabledIds) 与单账号 perAccountGrants 精确对账，自动排除禁用/已删号
 *  7. 旧 schema=3 缓存升级到 schema=4 自动失效重拉
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { UsageTracker, parsePackTimeMs, calculatePackDailyGrant } = require(path.join(ROOT, 'out', 'usageTracker.js'));
const { todayCN } = require(path.join(ROOT, 'out', 'checkinService.js'));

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
  console.log('=== 今日统计资源包对账与分页回归测试 ===\n');

  // [1] 时间解析
  console.log('[1/4] parsePackTimeMs 多格式解析');
  const dec1ZeroUtc8 = Date.UTC(2026, 11, 1, -8, 0, 0); // 2026-12-01 00:00:00+08:00
  check(
    '无时区 YYYY-MM-DD HH:mm:ss 按 UTC+8 解析准确',
    parsePackTimeMs('2026-12-01 00:00:00') === dec1ZeroUtc8,
    `actual=${parsePackTimeMs('2026-12-01 00:00:00')} expected=${dec1ZeroUtc8}`
  );
  check(
    '毫秒与秒级时间戳及 ISO 带时区字符串解析准确',
    parsePackTimeMs(dec1ZeroUtc8) === dec1ZeroUtc8 &&
      parsePackTimeMs(Math.floor(dec1ZeroUtc8 / 1000)) === dec1ZeroUtc8 &&
      parsePackTimeMs('2026-12-01T00:00:00+08:00') === dec1ZeroUtc8 &&
      parsePackTimeMs('') === null &&
      parsePackTimeMs(0) === null
  );

  // [2] 资源包日增计算（月初重置 / 防双重计数 / Pro 非1号续期）
  console.log('\n[2/4] calculatePackDailyGrant 周期重置与防重复');
  const dec1Packs = [
    // 老账号基础体验包：CreateTime 为 7 月，CycleStartTime 为 12 月 1 号 00:00:00
    {
      PackageCode: 'TCACA_code_008_cfWoLwvjU4',
      CapacitySize: 500,
      CycleCapacitySizePrecise: '500',
      CreateTime: new Date('2026-07-25T16:09:56+08:00').getTime(),
      CycleStartTime: '2026-12-01 00:00:00'
    },
    // 当日签到包：CreateTime 与 CycleStartTime 均在 12-01（只计一次 +100）
    {
      PackageCode: 'TCACA_code_007_nzdH5h4Nl0',
      CapacitySize: 100,
      CycleCapacitySizePrecise: '100',
      CreateTime: new Date('2026-12-01T07:07:11+08:00').getTime(),
      CycleStartTime: '2026-12-01 07:07:10'
    },
    // 昨日历史签到包（不应计入）
    {
      PackageCode: 'TCACA_code_007_nzdH5h4Nl0',
      CapacitySize: 100,
      CycleCapacitySizePrecise: '100',
      CreateTime: new Date('2026-11-30T00:27:37+08:00').getTime(),
      CycleStartTime: '2026-11-30 00:27:37'
    }
  ];
  check(
    '月初 1 号老号：基础体验包 CycleStartTime 重置(500) + 签到(100) = 600 且只算一次',
    calculatePackDailyGrant(dec1Packs, '2026-12-01') === 600,
    `actual=${calculatePackDailyGrant(dec1Packs, '2026-12-01')}`
  );

  const newRegDec1Packs = [
    // 1 号当天刚注册的新号：CreateTime 与 CycleStartTime 都在 12-01，绝不可重复计成 1000
    {
      PackageCode: 'TCACA_code_008_cfWoLwvjU4',
      CapacitySize: 500,
      CycleCapacitySizePrecise: '500',
      CreateTime: new Date('2026-12-01T09:15:00+08:00').getTime(),
      CycleStartTime: '2026-12-01 09:15:00'
    }
  ];
  check(
    '月初 1 号新注册账号体验包 CreateTime 与 CycleStartTime 同在当日不双重计数',
    calculatePackDailyGrant(newRegDec1Packs, '2026-12-01') === 500,
    `actual=${calculatePackDailyGrant(newRegDec1Packs, '2026-12-01')}`
  );

  const proRenewMidMonth = [
    {
      PackageCode: 'TCACA_code_002_AkiJS3ZHF5',
      CapacitySize: 2000,
      CycleCapacitySizePrecise: '2000',
      CreateTime: new Date('2026-09-15T10:00:00+08:00').getTime(),
      CycleStartTime: '2026-12-15 00:00:00'
    },
    {
      PackageCode: 'TCACA_code_007_nzdH5h4Nl0',
      CapacitySize: 100,
      CycleCapacitySizePrecise: '100',
      CreateTime: new Date('2026-12-15T08:00:00+08:00').getTime(),
      CycleStartTime: '2026-12-15 08:00:00'
    }
  ];
  check(
    'Pro 订阅包非 1 号(15号)周期重置准确计入实际月额度 2000 + 签到 100 = 2100',
    calculatePackDailyGrant(proRenewMidMonth, '2026-12-15') === 2100,
    `actual=${calculatePackDailyGrant(proRenewMidMonth, '2026-12-15')}`
  );

  // [3] 端到端 HTTP 桩：分页拉取 >100 资源包 + 多账号精确对账
  console.log('\n[3/4] 端到端 HTTP 分页拉取(>100 包)与顶栏/单卡对账');
  const today = todayCN();
  const todayMidMs = new Date(`${today}T08:30:00+08:00`).getTime();
  const oldMs = todayMidMs - 40 * 86400_000;
  let resourcePagesRequested = [];

  const { server, baseUrl } = await startMockServer((req, res, body) => {
    if (req.url === '/billing/meter/get-user-request-usage') {
      const uid = req.headers['x-user-id'];
      const rows = uid === 'uid-1'
        ? [{ requestId: 'r-1', credit: 12.5, model: 'mimo-v2.6-pro', client: 'CodeBuddyIDE', requestTime: `${today} 10:00:00` }]
        : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data: { total: rows.length, data: rows } }));
      return;
    }
    if (req.url === '/v2/billing/meter/get-user-resource') {
      const uid = req.headers['x-user-id'];
      const page = Number(body?.PageNumber || 1);
      resourcePagesRequested.push(`${uid}:p${page}`);
      if (uid === 'uid-1') {
        // 105 个包：第 1 页全旧包(100 个)，第 2 页放 3 个旧包 + 今日签到(+100) + 周期重置(+500)
        const page1 = Array.from({ length: 100 }, (_, i) => ({
          PackageCode: 'TCACA_code_007_nzdH5h4Nl0',
          CapacitySize: 100,
          CycleCapacitySizePrecise: '100',
          CreateTime: oldMs - i * 86400_000,
          CycleStartTime: '2026-08-01 00:00:00'
        }));
        const page2 = [
          { PackageCode: 'TCACA_code_007_nzdH5h4Nl0', CapacitySize: 100, CycleCapacitySizePrecise: '100', CreateTime: oldMs, CycleStartTime: '2026-08-02 00:00:00' },
          { PackageCode: 'TCACA_code_007_nzdH5h4Nl0', CapacitySize: 100, CycleCapacitySizePrecise: '100', CreateTime: todayMidMs, CycleStartTime: `${today} 08:30:00` },
          { PackageCode: 'TCACA_code_008_cfWoLwvjU4', CapacitySize: 500, CycleCapacitySizePrecise: '500', CreateTime: oldMs, CycleStartTime: `${today} 00:00:00` }
        ];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          data: { Response: { Data: { TotalCount: 103, Accounts: page === 1 ? page1 : page2 } } }
        }));
        return;
      }
      // uid-2 / uid-disabled：单页含 100 + 500 = 600
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        code: 0,
        data: {
          Response: {
            Data: {
              TotalCount: 2,
              Accounts: [
                { PackageCode: 'TCACA_code_007_nzdH5h4Nl0', CapacitySize: 100, CycleCapacitySizePrecise: '100', CreateTime: todayMidMs, CycleStartTime: `${today} 08:30:00` },
                { PackageCode: 'TCACA_code_008_cfWoLwvjU4', CapacitySize: 500, CycleCapacitySizePrecise: '500', CreateTime: oldMs, CycleStartTime: `${today} 00:00:00` }
              ]
            }
          }
        }
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddyrelay-usage-grants-'));
  try {
    const usageFile = path.join(tmpDir, 'usage-records.json');
    const dailyStatsFile = path.join(tmpDir, 'daily-stats.json');

    // [4] 预置旧版 schema=3 缓存验证自动升级重置
    fs.writeFileSync(dailyStatsFile, JSON.stringify({
      schema: 3,
      date: today,
      consumed: 0,
      grants: 100,
      perAccountConsumed: { 'acc-1': 0 },
      perAccountGrants: { 'acc-1': 100 },
      recentRequests: [],
      fetchState: { 'acc-1': { ts: Date.now(), fails: 0 } }
    }), 'utf8');

    const tracker = new UsageTracker(usageFile);
    const staleSummary = tracker.getDailySummary(['acc-1']);
    check(
      '旧版 schema=3 缓存自动失效不残留错误单号 +100，触发重新拉取',
      staleSummary.totalAwarded === 0 && Object.keys(staleSummary.perAccountGrants).length === 0,
      JSON.stringify(staleSummary)
    );

    const changed = await tracker.refreshOfficialStats([
      { id: 'acc-1', token: 't1', uid: 'uid-1', domain: baseUrl },
      { id: 'acc-2', token: 't2', uid: 'uid-2', domain: baseUrl },
      { id: 'acc-disabled', token: 't3', uid: 'uid-disabled', domain: baseUrl }
    ], { force: true });

    const enabledSum = tracker.getDailySummary(['acc-1', 'acc-2']);
    check(
      '分页拉取 >100 资源包不漏计，单号均精确为 600',
      changed &&
        resourcePagesRequested.includes('uid-1:p1') &&
        resourcePagesRequested.includes('uid-1:p2') &&
        enabledSum.perAccountGrants['acc-1'] === 600 &&
        enabledSum.perAccountGrants['acc-2'] === 600,
      JSON.stringify({ resourcePagesRequested, enabledSum })
    );
    check(
      '顶栏汇总与启用账号卡片之和 100% 一致(1200)，且自动剔除已禁用账号',
      enabledSum.totalAwarded === 1200 && enabledSum.totalConsumed === 12.5,
      JSON.stringify(enabledSum)
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log(`\n今日统计对账回归测试结果: ${passed} 通过, ${failed} 失败`);
  if (failed > 0) {
    failures.forEach((f) => console.error(`  - ${f.name}: ${f.detail}`));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('回归测试异常:', err);
  process.exit(1);
});
