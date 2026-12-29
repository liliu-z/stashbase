import assert from 'node:assert/strict';
import test from 'node:test';

import { buildPatrolQueries, formatPatrolDigest } from './posthog-daily-patrol.mjs';

test('buildPatrolQueries includes per-runtime turn health and non-crash behavioral anomaly queries', () => {
  const queries = buildPatrolQueries(24);
  assert.match(queries.turnsByRuntime, /GROUP BY runtime, outcome/);
  assert.match(queries.agentConnectionAnomalies, /properties\.source = 'agent'/);
  assert.match(queries.agentConnectionAnomalies, /operation, ''\) = 'connection'/);
  assert.match(queries.unansweredTurns, /'runtime_dispatched'/);
  assert.match(queries.internalLeakErrors, /ENOENT/);
  assert.match(queries.internalLeakErrors, /AppData/);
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
