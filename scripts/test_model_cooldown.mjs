#!/usr/bin/env node
/**
 * 模型级 429 被动记录：重置时刻解析与宿主日志行解析的回归断言。
 * 只跑纯函数，不发网络请求；依赖 compile 生成的 out/ 产物。
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mc = require(path.join(ROOT, 'out', 'cooldownLogWatcher.js'));
const { PATHS } = require(path.join(ROOT, 'out', 'constants.js'));

let failed = 0;
let passed = 0;
function gate(name, ok, detail) {
  if (ok) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function mustThrow(fn) {
  try {
    fn();
    return false;
  } catch (_) {
    return true;
  }
}

const msg = '您的使用量已超出频率限制，将在 2026-11-05 22:48:00 UTC+8 重置，您也可以切换其他模型继续使用。';
gate('UTC+8 重置时刻换算', mc.parseResetAt(msg) === Date.UTC(2026, 10, 5, 14, 48, 0));
gate('UTC+0 重置时刻换算', mc.parseResetAt('将在 2026-11-05 22:48:00 UTC+0 重置') === Date.UTC(2026, 10, 5, 22, 48, 0));
gate('UTC-5 重置时刻换算', mc.parseResetAt('将在 2026-11-05 22:48:00 UTC-5 重置') === Date.UTC(2026, 10, 6, 3, 48, 0));
gate('缺重置时刻必须抛错而非猜测冷却', mustThrow(() => mc.parseResetAt('rate limited, no reset time')));

const LOG_LINE = '2026-11-05 17:06:45.940 [error] [ResultHandler.handleError] errorMessage ' +
  JSON.stringify({
    requestId: 'req-1',
    createTime: 1793869605940,
    error: {
      code: 6004,
      message: msg,
      requestId: 'req-1',
      traceId: 'trace-1',
      model: 'deepseek-v4.1-flash'
    }
  });
const parsed = mc.parseErrorLine(LOG_LINE);
gate('日志行解析出限流码', parsed && parsed.code === 6004, JSON.stringify(parsed));
gate('日志行解析出模型 ID', parsed && parsed.model === 'deepseek-v4.1-flash', JSON.stringify(parsed));
gate('日志行解析出 requestId 与撞限时间',
  parsed && parsed.requestId === 'req-1' && parsed.hitAt === 1793869605940, JSON.stringify(parsed));
gate('非目标日志行返回 null', mc.parseErrorLine('2026-11-05 17:06:46.364 [info] [MsgCenter] GET summary status=200') === null);
gate('errorMessage 损坏必须抛错而非静默跳过', mustThrow(() =>
  mc.parseErrorLine('2026-11-05 17:06:45.940 [error] [ResultHandler.handleError] errorMessage {"error":')));

// 2026-11-05 死循环事故回归：genie 会话会把聊天内容（含日志示例文本）原样写进日志，
// 旧行内子串匹配把对话复述行误判成 429 事件，解析抛错未隔离导致扩展宿主反复崩溃。
const pollutedStream = '2026-11-05 19:30:00.000 [info] [StreamParser] 参数解析完成: chatcmpl-x - 参数: arguments - 值: ' +
  '{"command":"copyText","text":"[error] [ResultHandler.handleError] errorMessage {\\"code\\":6004,\\"model\\":\\"x\\"}"}';
gate('对话工具参数里复述的日志示例不得误判（旧版在此崩溃）', mc.parseErrorLine(pollutedStream) === null);
const pollutedMd = '- **上游 429 协议分析：** 宿主在聊天遭遇 429 时会写入 [error] [ResultHandler.handleError] errorMessage ' +
  '{"error":{"code":6004,"message":"将在 2026-11-05 22:48:00 UTC+8 重置","model":"deepseek-v4.1-flash"}}';
gate('会话 markdown 复述行不得误判', mc.parseErrorLine(pollutedMd) === null);
const pollutedLevel = '2026-11-05 19:30:00.000 [info] [ResultHandler.handleError] errorMessage {"error":{"code":6004,"message":"将在 2026-11-05 22:48:00 UTC+8 重置","model":"x"}}';
gate('非 [error] 级别的同构行不得误判', mc.parseErrorLine(pollutedLevel) === null);

const UID = '883ad9d4-211e-4214-afeb-4d123d11b0f4';
gate('从 identity 行提取账号 uid', mc.extractUid(`identity={"uid":"${UID}","tenant_id":"personal"}`) === UID);
gate('从 currentUid 行提取账号 uid', mc.extractUid(`Pushing config to all targets, currentUid: ${UID}, instance: snzg2n`) === UID);
gate('无账号信息的行返回空串', mc.extractUid('[info] [MsgCenter] status=200') === '');

// ── CodeBuddy 5.0.0 新版日志格式兼容断言 ──
gate(
  '5.0.0 省略 UTC 后缀的重置时刻默认按 UTC+8 换算',
  mc.parseResetAt('您的免费额度已用尽，将在 2026-11-30 08:47:00 重置') === Date.UTC(2026, 10, 30, 0, 47, 0)
);

const v5SyncLine =
  '2026-11-29 10:05:12.110 [info] [IdeAgentSessionManager] session config synced conversation=conv-500-a model=deepseek-v4.1-flash agentModel="deepseek-v4.1-flash" mode=bypassPermissions';
const v5Synced = mc.extractV5SessionModel(v5SyncLine);
gate(
  '5.0.0 提取会话模型映射 (conversationId -> modelId)',
  Boolean(v5Synced && v5Synced.conversationId === 'conv-500-a' && v5Synced.modelId === 'deepseek-v4.1-flash'),
  JSON.stringify(v5Synced)
);
gate(
  '5.0.0 自动忽略 custom-local 自定义模型',
  mc.extractV5SessionModel(
    '2026-11-29 10:05:12.110 [info] [IdeAgentSessionManager] session config synced conversation=conv-500-b model=custom-local:my-model'
  ) === null
);

const convMap = new Map([['conv-500-a', 'deepseek-v4.1-flash']]);
const v5ErrLine =
  '2026-11-29 13:15:02.456 [error] [AgentSessionManager] execute ERROR: conversationId=conv-500-a, errorCode=6004, traceId=trace-v5-1, message=您的使用量已超出频率限制，将在 2026-11-30 08:47:00 UTC+8 重置';
const v5Parsed = mc.parseV5ErrorLine(v5ErrLine, convMap, '');
gate(
  '5.0.0 execute ERROR 解析出 6004、归属模型与 traceId',
  Boolean(
    v5Parsed &&
      v5Parsed.code === 6004 &&
      v5Parsed.model === 'deepseek-v4.1-flash' &&
      v5Parsed.requestId === 'trace-v5-1'
  ),
  JSON.stringify(v5Parsed)
);
gate(
  '5.0.0 非 [error] 行或对话复述行不得误判为 execute ERROR',
  mc.parseV5ErrorLine(
    '2026-11-29 13:15:02.456 [info] [AgentSessionManager] execute ERROR: conversationId=conv-500-a, errorCode=6004, traceId=x, message=2026-11-30 08:47:00'
  ) === null &&
    mc.parseV5ErrorLine(
      '正文复述: 2026-11-29 13:15:02.456 [error] [AgentSessionManager] execute ERROR: conversationId=conv-500-a, errorCode=6004, traceId=x, message=2026-11-30 08:47:00'
    ) === null
);

// 5.0.0 CooldownLogWatcher 沙盒行为实测（启动历史行不误发事件，增量行精确触发 rateLimit/usageLog/quotaHint）
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'buddyrelay-v5-log-'));
const origCooldownFile = PATHS.COOLDOWN_EVENTS_FILE;
try {
  PATHS.COOLDOWN_EVENTS_FILE = path.join(tmpRoot, 'cooldown-events.json');
  const watcher = new mc.CooldownLogWatcher();
  let usageCount = 0;
  let quotaHints = [];
  let rateLimits = [];
  watcher.on('usageLog', () => { usageCount++; });
  watcher.on('quotaHint', (ev) => { quotaHints.push(ev.reason); });
  watcher.on('rateLimit', (ev) => { rateLimits.push(ev); });

  const fakeLog = path.join(tmpRoot, 'copilot.log');
  const futureDate = new Date(Date.now() + 6 * 3600 * 1000 + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const futureStr = `${futureDate.getUTCFullYear()}-${pad(futureDate.getUTCMonth() + 1)}-${pad(futureDate.getUTCDate())} ${pad(futureDate.getUTCHours())}:${pad(futureDate.getUTCMinutes())}:00 UTC+8`;

  // 初始扫描 (allowRateLimitEmit=false)：建立 uid & model 映射，不误发增量事件
  watcher.processLine(fakeLog, `2026-11-29 10:00:00.000 [info] identity={"uid":"${UID}","tenant_id":"personal"}`, false);
  watcher.processLine(fakeLog, v5SyncLine, false);
  watcher.processLine(fakeLog, '2026-11-29 10:01:00.000 [info] [AgentSessionManager] execute SUCCESS: conversationId=conv-500-a, requestId=r0', false);
  watcher.processLine(fakeLog, '2026-11-29 10:02:00.000 [info] [HTTP STATUS] end POST /v2/chat/rate-limit/progress | Status: 200 | Trace: t0', false);
  gate('5.0.0 启动历史扫描不误发 usageLog / quotaHint', usageCount === 0 && quotaHints.length === 0, `usage=${usageCount} hints=${quotaHints.join(',')}`);

  // 运行期增量追加 (allowRateLimitEmit=true)
  watcher.processLine(fakeLog, '2026-11-29 13:10:00.000 [info] [AgentSessionManager] execute SUCCESS: conversationId=conv-500-a, requestId=r1', true);
  watcher.processLine(fakeLog, '2026-11-29 13:11:00.000 [info] [HTTP STATUS] end POST /v2/chat/rate-limit/progress | Status: 200 | Trace: t1', true);
  const nowLocal = new Date();
  const nowStamp = `${nowLocal.getFullYear()}-${pad(nowLocal.getMonth() + 1)}-${pad(nowLocal.getDate())} ${pad(nowLocal.getHours())}:${pad(nowLocal.getMinutes())}:${pad(nowLocal.getSeconds())}.100`;
  watcher.processLine(
    fakeLog,
    `${nowStamp} [error] [AgentSessionManager] execute ERROR: conversationId=conv-500-a, errorCode=6004, traceId=trace-v5-live, message=频率限制，将在 ${futureStr} 重置`,
    true
  );

  const saved = mc.loadCooldownEvents();
  gate('5.0.0 增量 execute SUCCESS 触发 usageLog 与 quotaHint', usageCount === 1 && quotaHints.includes('execute_success'), `usage=${usageCount} hints=${quotaHints.join(',')}`);
  gate('5.0.0 增量 rate-limit/progress 触发 quotaHint', quotaHints.includes('rate_limit_progress'), quotaHints.join(','));
  gate(
    '5.0.0 增量 6004 写入 byUid 并触发 rateLimit 联动事件',
    Boolean(saved.byUid[UID]?.['deepseek-v4.1-flash'] && rateLimits.length === 1 && rateLimits[0].model === 'deepseek-v4.1-flash'),
    JSON.stringify({ saved: saved.byUid, rateLimits })
  );
  watcher.stop();
} finally {
  PATHS.COOLDOWN_EVENTS_FILE = origCooldownFile;
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n模型冷却被动解析测试: ${passed} 通过, ${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
