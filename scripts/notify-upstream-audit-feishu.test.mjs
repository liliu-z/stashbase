import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildFeishuPayload,
  formatAuditDigest,
  sendFeishuNotification,
} from './notify-upstream-audit-feishu.mjs';

const fixedDate = new Date('2026-12-18T00:37:00Z');

test('marks all-pass audit clearly as 无问题 and includes StashBase keyword', () => {
  const digest = formatAuditDigest({
    externalReport: {
      checks: [
        { name: 'templates-index', status: 'pass', detail: '200 OK' },
        { name: 'speech-model', status: 'pass', detail: '3 parts ok' },
      ],
    },
    agentsReport: {
      reports: [
        {
          id: 'claude',
          installedVersion: '2.1.309',
          checks: [{ name: 'claude-tool-inventory', status: 'pass', detail: 'all known' }],
        },
        {
          id: 'codex',
          installedVersion: '0.119.0',
          checks: [{ name: 'codex-protocol', status: 'pass', detail: 'ok' }],
        },
        {
          id: 'antigravity',
          installedVersion: '0.1.5',
          checks: [
            { name: 'agy-acp-init', status: 'pass', detail: 'ok' },
            { name: 'agy-acp-session', status: 'skip', detail: 'signed out' },
          ],
        },
      ],
    },
    eventName: 'schedule',
    runUrl: 'https://github.com/liliu-z/stashbase/actions/runs/123',
    now: fixedDate,
  });

  assert.equal(digest.verdict, 'ok');
  assert.equal(digest.problemCount, 0);
  assert.equal(digest.warningCount, 0);
  assert.match(digest.text, /^🟢 \[无问题 · 全部正常\] StashBase 上游兼容巡检/);
  assert.match(digest.text, /Claude \(2\.1\.309\): ✅ 正常/);
  assert.match(digest.text, /Codex \(0\.119\.0\): ✅ 正常/);
  assert.match(digest.text, /Antigravity \(0\.1\.5\): ✅ 正常（1 通过 \/ 1 跳过）/);
  assert.doesNotMatch(digest.text, /问题与预警明细/);
  assert.match(digest.text, /https:\/\/github\.com\/liliu-z\/stashbase\/actions\/runs\/123/);
});

test('marks warn-only audit clearly as 有预警 and lists warning detail', () => {
  const digest = formatAuditDigest({
    externalReport: {
      checks: [{ name: 'templates-index', status: 'pass', detail: 'ok' }],
    },
    agentsReport: {
      reports: [
        {
          id: 'claude',
          installedVersion: '2.2.0',
          checks: [
            { name: 'claude-tool-inventory', status: 'warn', detail: '4 new non-file tool(s): Foo, Bar' },
          ],
        },
      ],
    },
    eventName: 'workflow_dispatch',
    now: fixedDate,
  });

  assert.equal(digest.verdict, 'warning');
  assert.equal(digest.problemCount, 0);
  assert.equal(digest.warningCount, 1);
  assert.match(digest.text, /^🟡 \[有预警 · 建议关注\] StashBase 上游兼容巡检/);
  assert.match(digest.text, /触发：手动触发/);
  assert.match(digest.text, /⚠️ \[预警\] \[Claude\] claude-tool-inventory: 4 new non-file tool\(s\): Foo, Bar/);
});

test('marks failing checks or failed CI jobs clearly as 有问题', () => {
  const digest = formatAuditDigest({
    externalReport: null,
    externalError: '未生成巡检报告文件',
    externalJobResult: 'failure',
    agentsReport: {
      reports: [
        {
          id: 'claude',
          installedVersion: '2.3.0',
          checks: [
            { name: 'claude-tool-inventory', status: 'fail', detail: 'New high-risk tool: EditFileV2' },
          ],
        },
      ],
    },
    agentsJobResult: 'failure',
    eventName: 'workflow_call',
    now: fixedDate,
  });

  assert.equal(digest.verdict, 'problem');
  assert.ok(digest.problemCount >= 3);
  assert.match(digest.text, /^🔴 \[有问题 · 需要处理\] StashBase 上游兼容巡检/);
  assert.match(digest.text, /触发：发版前门禁/);
  assert.match(digest.text, /❌ \[有问题\] \[Claude\] claude-tool-inventory: New high-risk tool: EditFileV2/);
  assert.match(digest.text, /❌ \[有问题\] \[外部依赖\] 未生成巡检报告文件/);
});

test('builds signed Feishu payload when secret is configured and rejects nonzero Feishu code', async () => {
  const unsigned = buildFeishuPayload('StashBase ok');
  assert.deepEqual(unsigned, { msg_type: 'text', content: { text: 'StashBase ok' } });

  const signed = buildFeishuPayload('StashBase ok', { secret: 'my-secret', timestampSec: 1700000000 });
  assert.equal(signed.timestamp, '1700000000');
  assert.equal(typeof signed.sign, 'string');
  assert.ok(signed.sign.length > 20);

  await assert.rejects(
    sendFeishuNotification('https://open.feishu.cn/open-apis/bot/v2/hook/test', 'StashBase test', {
      fetchImpl: async () => new Response(JSON.stringify({ code: 19024, msg: 'Key Words Not Found' }), { status: 200 }),
    }),
    /code=19024/,
  );

  const okResp = await sendFeishuNotification('https://open.feishu.cn/open-apis/bot/v2/hook/test', 'StashBase test', {
    fetchImpl: async () => new Response(JSON.stringify({ code: 0, msg: 'success' }), { status: 200 }),
  });
  assert.match(okResp, /"code":0/);
});
