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

  assert.match(digest, /- claude: 14 轮（成功 85\.7% · 失败 2/);
  assert.match(digest, /- stashbase: 8 轮（成功 100\.0%/);
  assert.match(digest, /Agent 行为异常信号/);
  assert.match(digest, /\[建连拒绝\/断连\] claude \(1人\/3次\): That session could not be found\./);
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
