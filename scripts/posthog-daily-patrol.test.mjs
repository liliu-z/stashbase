import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildPatrolQueries,
  formatPatrolDigest,
  formatPatrolFailureAlert,
} from './posthog-daily-patrol.mjs';

test('buildPatrolQueries includes per-runtime turn health and non-crash behavioral anomaly queries', () => {
  const queries = buildPatrolQueries(24);
  assert.match(queries.turnsByRuntime, /GROUP BY runtime, outcome/);
  assert.match(queries.agentConnectionAnomalies, /properties\.source = 'agent'/);
  assert.match(queries.agentConnectionAnomalies, /operation, ''\) = 'connection'/);
  assert.match(queries.unansweredTurns, /'runtime_dispatched'/);
  assert.match(queries.internalLeakErrors, /ENOENT/);
  assert.match(queries.internalLeakErrors, /AppData/);
  assert.match(queries.internalLeakErrors, /chat\[\.\]json\|session\[\.\]jsonl/);
  assert.match(queries.internalLeakErrors, /operation, ''\) != 'startup'/);
  assert.match(queries.errorTop, /operation, ''\) != 'app-update'/);
  assert.match(queries.warnings, /NOT IN \('app-update', 'http\.account'\)/);
  assert.match(queries.networkNoise, /'app-update'/);
  assert.match(queries.permissionCardSummary, /uniqExactIf\(properties\.turn_id/);
  assert.match(queries.accountLoginSummary, /'account_login_started', 'account_login_result'/);
  assert.match(queries.accountLoginSummary, /count\(\) AS tried_installs/);
  assert.match(queries.agentLoginSummary, /event = 'agent_setup_stage'/);
  assert.match(queries.agentLoginSummary, /properties\.context\.action, ''\) = 'login'/);
  assert.match(queries.agentLoginSummary, /count\(\) AS tried_installs/);
});

test('buildPatrolQueries avoids invalid HogQL string escapes inside SQL literals', () => {
  const queries = buildPatrolQueries(24);
  const validHogqlEscapes = new Set(['\\', "'", '"', 'n', 'r', 't', 'b', 'f', '0', 'a', 'v', 'e', 'x', 'u']);
  for (const [name, sql] of Object.entries(queries)) {
    const stringLiterals = sql.match(/'(?:\\.|''|[^'\\])*'/g) ?? [];
    for (const literal of stringLiterals) {
      for (let i = 1; i < literal.length - 1; i += 1) {
        if (literal[i] !== '\\') continue;
        const next = literal[i + 1];
        assert.ok(
          validHogqlEscapes.has(next),
          `Query "${name}" contains unrecognised HogQL escape "\\${next}" in ${literal}`,
        );
        i += 1;
      }
    }
  }
});

test('formatPatrolDigest surfaces per-runtime breakdowns and behavioral anomalies clearly', () => {
  const digest = formatPatrolDigest({
    hours: 24,
    dateLabel: '2026/12/29 12:00:00',
    host: 'https://us.posthog.com',
    projectId: '384555',
    dashboardId: '2520647',
    overviewRows: [[10, 2, 5, 0, 3]],
    turnRows: [['success', 20, 8], ['failed', 2, 2]],
    turnsByRuntimeRows: [
      ['claude', 'success', 12, 5],
      ['claude', 'failed', 2, 2],
      ['stashbase', 'success', 8, 3],
    ],
    agentConnectionAnomalyRows: [
      ['claude', 'That session could not be found.', 1, 3],
    ],
    unansweredTurnRows: [
      ['codex', 'cancelled', 'runtime_dispatched', 4, 2],
    ],
    internalLeakRows: [
      ['agent', 'runtime', 'stashbase', 'ENOENT: no such file or directory, open .../chat.json', 1, 1],
    ],
  });

  assert.match(digest, /🔴 \[StashBase 每日健康巡检 · 有异常\]/);
  assert.match(digest, /- claude: 14 轮 · 失败 2 \(14\.3%\) · 成功 85\.7%/);
  assert.match(digest, /- stashbase: 8 轮 · 失败 0 \(0\.0%\) · 成功 100\.0%/);
  assert.match(digest, /Agent 行为异常信号/);
  assert.match(digest, /\[建连\/会话异常\] claude \(1人\/3次\): That session could not be found\./);
  assert.match(digest, /\[无响应放弃\] codex cancelled@runtime_dispatched: 4次 \/ 2人/);
  assert.match(digest, /\[内部路径\/原始错误泄漏\] agent\/runtime\/stashbase/);
});

test('formatPatrolFailureAlert includes StashBase keyword, error summary, and run URL', () => {
  const alert = formatPatrolFailureAlert({
    hours: 24,
    dateLabel: '2027/01/01 07:37:52',
    errorText: [
      'Error: PostHog query failed (400): {"code":"hogql_syntax_error","detail":"unrecognised escape"}',
      '    at hogql (file:///repo/scripts/posthog-daily-patrol.mjs:392:13)',
    ].join('\n'),
    runUrl: 'https://github.com/liliu-z/stashbase/actions/runs/53056564262',
  });

  assert.match(alert, /StashBase/);
  assert.match(alert, /每日健康巡检失败/);
  assert.match(alert, /PostHog query failed \(400\)/);
  assert.doesNotMatch(alert, /at hogql/);
  assert.match(alert, /https:\/\/github\.com\/liliu-z\/stashbase\/actions\/runs\/53056564262/);
});

test('formatPatrolDigest evaluates login health by failure rate (cancellations acceptable) and collapses noise', () => {
  const digest = formatPatrolDigest({
    hours: 24,
    dateLabel: '2027/01/01 11:30:00',
    host: 'https://us.posthog.com',
    projectId: '384555',
    dashboardId: '2520647',
    overviewRows: [[23, 6, 39, 0, 11, 287]],
    turnRows: [['success', 93, 20], ['cancelled', 3, 2]],
    turnsByRuntimeRows: [
      ['antigravity', 'success', 52, 12],
      ['antigravity', 'cancelled', 3, 2],
    ],
    errorTopRows: [
      ['agent', 'tool', 'antigravity', 'AGENT_TOOL_FAILED', 'line1\nline2\nline3', 2, 4, ''],
    ],
    networkNoiseRows: [
      ['app-update', 9, 115],
      ['http.account', 6, 172],
    ],
    permissionCardSummaryRows: [
      [15, 11, 4],
    ],
    permissionRows: [
      ['local_allow', '', 1243, 13],
      ['card_shown', 'write', 13, 3],
      ['card_allow', 'write', 11, 2],
      ['card_allow_session', 'write', 2, 2],
      ['card_shown', 'shell_network', 2, 2],
    ],
    accountLoginSummaryRows: [
      ['google', 12, 9, 0, 2, 1],
    ],
    accountLoginRows: [
      ['google', 'success', '', 10, 9],
      ['google', 'cancelled', 'user_cancelled', 2, 2],
    ],
    agentLoginSummaryRows: [
      ['antigravity', 5, 5, 0, 0, 0],
      ['claude', 2, 0, 0, 2, 0],
    ],
    agentLoginRows: [
      ['antigravity', 'success', '', 5, 5],
      ['antigravity', 'failed', 'authentication', 1, 1],
      ['claude', 'cancelled', 'authentication', 2, 2],
    ],
  });

  // Zero login failures, zero turn failures, <3 installs per product error => green verdict!
  assert.match(digest, /🟢 \[StashBase 每日健康巡检 · 正常\]/);
  assert.match(
    digest,
    /• 账号\(google\): 12人尝试 · 失败 0人 \(0\.0%\) · 成功 9人 · 取消 2人 · 未完成 1人/,
  );
  assert.match(
    digest,
    /• Agent\(antigravity\): 5人尝试 · 失败 0人 \(0\.0%\) · 成功 5人/,
  );
  assert.match(
    digest,
    /  - 失败明细: failed\/authentication 1次\/1人（均已重试成功）/,
  );
  assert.match(
    digest,
    /• Agent\(claude\): 2人尝试 · 失败 0人 \(0\.0%\) · 成功 0人 · 取消 2人/,
  );
  assert.doesNotMatch(digest, /cancelled\/authentication/);
  assert.match(digest, /• 权限弹卡频率: 96 轮对话弹卡 15次（11 轮触发\/11\.5% · 4人 · 通过 13\/15）/);
  assert.match(digest, /  - 弹卡来源: write 13 · shell_network 2/);
  assert.doesNotMatch(digest, /local_allow/);
  assert.match(digest, /agent\/tool\/antigravity\/AGENT_TOOL_FAILED: line1 line2 line3/);
  assert.match(digest, /🌐 更新与网络抖动（参考，不计入异常）: app-update 9人\/115次 · http\.account 6人\/172次/);
});
