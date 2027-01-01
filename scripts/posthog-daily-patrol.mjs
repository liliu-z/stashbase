#!/usr/bin/env node
/**
 * Daily PostHog health & behavioral anomaly patrol digest for packaged StashBase builds.
 *
 * Requires only read access (`query:read`) to PostHog and posts a compact
 * structured summary to a Feishu custom bot webhook.
 *
 * Env:
 *   POSTHOG_PERSONAL_API_KEY   Personal API key with `query:read`
 *   POSTHOG_PROJECT_ID         PostHog project ID (e.g. 384555)
 *   POSTHOG_HOST               Defaults to https://us.posthog.com
 *   FEISHU_PATROL_WEBHOOK_URL  Feishu custom bot webhook URL
 *   POSTHOG_DASHBOARD_ID       Optional dashboard ID for direct link (default 2520647)
 *
 * Flags:
 *   --hours=24                 Lookback window in hours (default 24)
 *   --dry-run                  Print digest to stdout instead of posting to Feishu
 */

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

import { sendFeishuNotification } from './notify-upstream-audit-feishu.mjs';

export function fmtPct(part, total) {
  if (!total) return '0%';
  return `${((part / total) * 100).toFixed(1)}%`;
}

export function buildPatrolQueries(hours = 24) {
  const safeHours = Math.max(1, Math.min(720, Math.trunc(Number(hours) || 24)));
  const windowSql = `timestamp >= now() - INTERVAL ${safeHours} HOUR`;
  return {
    overview: `
      SELECT
        uniqExactIf(properties.installation_id, event IN ('app_active', 'document_engaged', 'agent_turn_started')) AS active_installs,
        uniqExactIf(properties.installation_id, event = 'application_error') AS error_installs,
        sumIf(coalesce(toInt(properties.occurrences), 1), event = 'application_error') AS error_events,
        uniqExactIf(properties.installation_id, event = 'server_start_failed') AS start_failed_installs,
        uniqExactIf(properties.installation_id, event = 'application_warning') AS warning_installs
      FROM events
      WHERE properties.app_distribution = 'packaged' AND ${windowSql}
    `,
    turns: `
      SELECT
        coalesce(properties.outcome, 'unknown') AS outcome,
        count() AS cnt,
        uniqExact(properties.installation_id) AS installs
      FROM events
      WHERE event = 'agent_turn_finished'
        AND properties.app_distribution = 'packaged'
        AND ${windowSql}
      GROUP BY outcome
      ORDER BY cnt DESC
    `,
    turnsByRuntime: `
      SELECT
        coalesce(properties.runtime, 'unknown') AS runtime,
        coalesce(properties.outcome, 'unknown') AS outcome,
        count() AS cnt,
        uniqExact(properties.installation_id) AS installs
      FROM events
      WHERE event = 'agent_turn_finished'
        AND properties.app_distribution = 'packaged'
        AND ${windowSql}
      GROUP BY runtime, outcome
      ORDER BY runtime ASC, cnt DESC
    `,
    errorTop: `
      SELECT
        coalesce(properties.source, '') AS source,
        coalesce(properties.operation, '') AS operation,
        coalesce(properties.runtime, '') AS runtime,
        coalesce(properties.diagnostic.code, '') AS code,
        left(coalesce(properties.diagnostic.message, ''), 80) AS msg,
        uniqExact(properties.installation_id) AS installs,
        sum(coalesce(toInt(properties.occurrences), 1)) AS total,
        arrayStringConcat(arraySlice(arrayFilter(x -> x != '', groupUniqArray(coalesce(properties.context.runtime_version, ''))), 1, 2), ',') AS rt_ver
      FROM events
      WHERE event = 'application_error'
        AND properties.app_distribution = 'packaged'
        AND ${windowSql}
      GROUP BY source, operation, runtime, code, msg
      ORDER BY installs DESC, total DESC
      LIMIT 6
    `,
    // Non-crash Agent behavioral anomalies:
    // 1) Pre-turn / connection-level Agent failures (e.g. empty-session resume refusal)
    agentConnectionAnomalies: `
      SELECT
        coalesce(properties.runtime, 'unknown') AS runtime,
        left(coalesce(properties.diagnostic.message, ''), 80) AS msg,
        uniqExact(properties.installation_id) AS installs,
        sum(coalesce(toInt(properties.occurrences), 1)) AS total
      FROM events
      WHERE event = 'application_error'
        AND properties.source = 'agent'
        AND coalesce(properties.operation, '') = 'connection'
        AND properties.app_distribution = 'packaged'
        AND ${windowSql}
      GROUP BY runtime, msg
      ORDER BY installs DESC, total DESC
      LIMIT 6
    `,
    // 2) Unanswered turns: user stopped or turn interrupted before any response/tool started
    unansweredTurns: `
      SELECT
        coalesce(properties.runtime, 'unknown') AS runtime,
        coalesce(properties.outcome, 'unknown') AS outcome,
        coalesce(properties.last_stage, 'none') AS last_stage,
        count() AS cnt,
        uniqExact(properties.installation_id) AS installs
      FROM events
      WHERE event = 'agent_turn_finished'
        AND coalesce(properties.outcome, '') IN ('cancelled', 'interrupted')
        AND coalesce(properties.last_stage, '') IN ('', 'submitted', 'host_accepted', 'runtime_dispatched')
        AND properties.app_distribution = 'packaged'
        AND ${windowSql}
      GROUP BY runtime, outcome, last_stage
      ORDER BY cnt DESC
      LIMIT 6
    `,
    // 3) Contract violation: internal AppData/ENOENT/SQLITE prose leaked into application_error
    internalLeakErrors: `
      SELECT
        coalesce(properties.source, '') AS source,
        coalesce(properties.operation, '') AS operation,
        coalesce(properties.runtime, '') AS runtime,
        left(coalesce(properties.diagnostic.message, ''), 80) AS msg,
        uniqExact(properties.installation_id) AS installs,
        sum(coalesce(toInt(properties.occurrences), 1)) AS total
      FROM events
      WHERE event = 'application_error'
        AND properties.app_distribution = 'packaged'
        AND ${windowSql}
        AND match(coalesce(properties.diagnostic.message, ''), '(?i)(ENOENT|SQLITE_|AppData|Application Support|chat[.]json|session[.]jsonl)')
      GROUP BY source, operation, runtime, msg
      ORDER BY installs DESC, total DESC
      LIMIT 5
    `,
    permissions: `
      SELECT
        coalesce(properties.decision, '') AS decision,
        coalesce(properties.reason, '') AS reason,
        count() AS cnt,
        uniqExact(properties.installation_id) AS installs
      FROM events
      WHERE event = 'agent_permission_result'
        AND properties.app_distribution = 'packaged'
        AND ${windowSql}
      GROUP BY decision, reason
      ORDER BY cnt DESC
      LIMIT 8
    `,
    friction: `
      SELECT
        coalesce(properties.kind, '') AS kind,
        coalesce(properties.runtime, '') AS runtime,
        count() AS cnt,
        uniqExact(properties.installation_id) AS installs
      FROM events
      WHERE event = 'agent_turn_friction'
        AND properties.app_distribution = 'packaged'
        AND ${windowSql}
      GROUP BY kind, runtime
      ORDER BY cnt DESC
      LIMIT 8
    `,
    warnings: `
      SELECT
        coalesce(properties.operation, '') AS operation,
        coalesce(properties.runtime, '') AS runtime,
        coalesce(properties.diagnostic.code, '') AS code,
        coalesce(properties.context.tool_failure_kind, '') AS tool_kind,
        uniqExact(properties.installation_id) AS installs,
        sum(coalesce(toInt(properties.occurrences), 1)) AS total
      FROM events
      WHERE event = 'application_warning'
        AND properties.app_distribution = 'packaged'
        AND ${windowSql}
      GROUP BY operation, runtime, code, tool_kind
      ORDER BY installs DESC, total DESC
      LIMIT 5
    `,
    scheduled: `
      SELECT
        coalesce(properties.outcome, '') AS outcome,
        coalesce(properties.reason, '') AS reason,
        count() AS cnt
      FROM events
      WHERE event = 'scheduled_task_run_result'
        AND properties.app_distribution = 'packaged'
        AND ${windowSql}
      GROUP BY outcome, reason
      ORDER BY cnt DESC
      LIMIT 6
    `,
    accountLogin: `
      SELECT
        coalesce(properties.method, 'unknown') AS method,
        coalesce(properties.outcome, 'unknown') AS outcome,
        coalesce(properties.reason, '') AS reason,
        count() AS cnt,
        uniqExact(properties.installation_id) AS installs
      FROM events
      WHERE event = 'account_login_result'
        AND properties.app_distribution = 'packaged'
        AND ${windowSql}
      GROUP BY method, outcome, reason
      ORDER BY cnt DESC
      LIMIT 10
    `,
    agentLogin: `
      SELECT
        coalesce(properties.runtime, 'unknown') AS runtime,
        coalesce(properties.outcome, 'unknown') AS outcome,
        coalesce(properties.failure_stage, '') AS failure_stage,
        count() AS cnt,
        uniqExact(properties.installation_id) AS installs
      FROM events
      WHERE event = 'agent_setup_result'
        AND properties.stage = 'login'
        AND coalesce(properties.runtime, '') != 'stashbase'
        AND properties.app_distribution = 'packaged'
        AND ${windowSql}
      GROUP BY runtime, outcome, failure_stage
      ORDER BY cnt DESC
      LIMIT 10
    `,
  };
}

export function formatPatrolDigest({
  hours,
  dateLabel,
  host,
  projectId,
  dashboardId,
  overviewRows = [],
  turnRows = [],
  turnsByRuntimeRows = [],
  errorTopRows = [],
  agentConnectionAnomalyRows = [],
  unansweredTurnRows = [],
  internalLeakRows = [],
  permissionRows = [],
  frictionRows = [],
  warningTopRows = [],
  scheduledRows = [],
  accountLoginRows = [],
  agentLoginRows = [],
}) {
  const [activeInstalls = 0, errorInstalls = 0, errorEvents = 0, startFailed = 0, warningInstalls = 0] =
    overviewRows[0] ?? [];

  const totalTurns = turnRows.reduce((acc, row) => acc + Number(row[1] ?? 0), 0);
  const turnMap = Object.fromEntries(turnRows.map(([outcome, cnt]) => [outcome, Number(cnt)]));
  const turnSummary = totalTurns
    ? `共 ${totalTurns} 轮（成功 ${fmtPct(turnMap.success ?? 0, totalTurns)} · 失败 ${turnMap.failed ?? 0} · 拦截 ${turnMap.blocked ?? 0} · 中断 ${turnMap.interrupted ?? 0} · 取消 ${turnMap.cancelled ?? 0}）`
    : '无数据';

  const lines = [
    `[StashBase 每日健康巡检] 过去 ${hours} 小时（${dateLabel}）`,
    '',
    `📊 核心概览（packaged）`,
    `• 活跃安装: ${activeInstalls} | 报错安装: ${errorInstalls}（${errorEvents} 次）| 启动失败: ${startFailed} | 预警安装: ${warningInstalls}`,
    `• Agent 轮次: ${turnSummary}`,
  ];

  if (turnsByRuntimeRows.length) {
    const byRuntime = new Map();
    for (const [runtime, outcome, cnt] of turnsByRuntimeRows) {
      const bucket = byRuntime.get(runtime) ?? { total: 0, success: 0, failed: 0, interrupted: 0, cancelled: 0, blocked: 0 };
      const n = Number(cnt ?? 0);
      bucket.total += n;
      if (outcome in bucket) bucket[outcome] += n;
      byRuntime.set(runtime, bucket);
    }
    for (const [runtime, stats] of byRuntime) {
      lines.push(
        `  - ${runtime}: ${stats.total} 轮（成功 ${fmtPct(stats.success, stats.total)} · 失败 ${stats.failed} · 中断 ${stats.interrupted} · 取消 ${stats.cancelled}）`,
      );
    }
  }

  lines.push('', `🔥 Top 报错（application_error）`);
  if (!errorTopRows.length) {
    lines.push('• 无报错 🎉');
  } else {
    for (const [source, op, rt, code, msg, installs, total, rtVer] of errorTopRows) {
      const tag = [source, op, rt, rtVer ? `v${rtVer}` : '', code].filter(Boolean).join('/');
      lines.push(`• [${installs}人/${total}次] ${tag}: ${msg || '(no message)'}`);
    }
  }

  if (agentConnectionAnomalyRows.length || unansweredTurnRows.length || internalLeakRows.length) {
    lines.push('', `🧭 Agent 行为异常信号（非崩溃退化）`);
    for (const [runtime, msg, installs, total] of agentConnectionAnomalyRows) {
      lines.push(`• [建连拒绝/断连] ${runtime} (${installs}人/${total}次): ${msg || '(no message)'}`);
    }
    for (const [runtime, outcome, lastStage, cnt, installs] of unansweredTurnRows) {
      lines.push(`• [无响应放弃] ${runtime} ${outcome}@${lastStage}: ${cnt}次 / ${installs}人`);
    }
    for (const [source, op, rt, msg, installs, total] of internalLeakRows) {
      const tag = [source, op, rt].filter(Boolean).join('/');
      lines.push(`• [内部路径/原始错误泄漏] ${tag} (${installs}人/${total}次): ${msg}`);
    }
  }

  lines.push('', `⚡ 体验摩擦 & 协议漂移（agent_turn_friction）`);
  if (!frictionRows.length) {
    lines.push('• 暂无数据（待 Schema 10 发版后生效）');
  } else {
    for (const [kind, rt, cnt, installs] of frictionRows) {
      lines.push(`• ${kind}${rt ? ` (${rt})` : ''}: ${cnt}次 / ${installs}人`);
    }
  }

  lines.push('', `🛡️ 权限拦截与审批（agent_permission_result）`);
  if (!permissionRows.length) {
    lines.push('• 无权限事件');
  } else {
    for (const [decision, reason, cnt, installs] of permissionRows) {
      lines.push(`• ${decision}${reason ? ` [${reason}]` : ''}: ${cnt}次 / ${installs}人`);
    }
  }

  lines.push('', `⚠️ 高频预期拒绝（application_warning Top 5）`);
  if (!warningTopRows.length) {
    lines.push('• 无预警');
  } else {
    for (const [op, rt, code, toolKind, installs, total] of warningTopRows) {
      const tag = [op, rt, code, toolKind].filter(Boolean).join('/');
      lines.push(`• [${installs}人/${total}次] ${tag}`);
    }
  }

  if (accountLoginRows.length || agentLoginRows.length) {
    lines.push('', `🔐 登录健康度（账号 & Agent CLI）`);
    for (const [method, outcome, reason, cnt, installs] of accountLoginRows) {
      const label = [outcome, reason].filter(Boolean).join('/');
      lines.push(`• 账号(${method}) · ${label}: ${cnt}次 / ${installs}人`);
    }
    for (const [runtime, outcome, failureStage, cnt, installs] of agentLoginRows) {
      const label = [outcome, failureStage].filter(Boolean).join('/');
      lines.push(`• Agent(${runtime}) · ${label}: ${cnt}次 / ${installs}人`);
    }
  } else {
    lines.push('', `🔐 登录健康度（账号 & Agent CLI）`, '• 暂无登录事件');
  }

  if (scheduledRows.length) {
    lines.push('', `⏰ 定时任务（scheduled_task_run_result）`);
    for (const [outcome, reason, cnt] of scheduledRows) {
      lines.push(`• ${outcome}${reason ? ` (${reason})` : ''}: ${cnt}次`);
    }
  }

  lines.push('', `🔗 看板详情: ${host}/project/${projectId}/dashboard/${dashboardId}`);
  return lines.join('\n');
}

function summarizeErrorText(errorText, maxLen = 400) {
  const raw = String(errorText ?? '').trim();
  if (!raw) return '无详细错误输出，请查看 GitHub Actions 运行日志。';
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const errorLine = lines.find((line) => /\bError:|failed\b/i.test(line)) ?? lines[0] ?? '';
  if (errorLine.length <= maxLen) return errorLine;
  return `${errorLine.slice(0, maxLen - 1)}…`;
}

export function formatPatrolFailureAlert({
  hours = 24,
  dateLabel,
  errorText = '',
  runUrl = '',
} = {}) {
  const lines = [
    `🔴 [StashBase 每日健康巡检失败] 过去 ${hours} 小时（${dateLabel}）`,
    '',
    '巡检脚本执行异常，今日巡检摘要未生成：',
    `• 错误信息: ${summarizeErrorText(errorText)}`,
  ];
  if (runUrl) {
    lines.push('', `🔗 运行日志: ${runUrl}`);
  }
  return lines.join('\n');
}

async function main() {
  const HOST = (process.env.POSTHOG_HOST || 'https://us.posthog.com').replace(/\/$/, '');
  const KEY = process.env.POSTHOG_PERSONAL_API_KEY;
  const PID = process.env.POSTHOG_PROJECT_ID;
  const WEBHOOK = (process.env.FEISHU_PATROL_WEBHOOK_URL || '').trim();
  const WEBHOOK_SECRET = (process.env.FEISHU_PATROL_WEBHOOK_SECRET || '').trim();
  const DASHBOARD_ID = process.env.POSTHOG_DASHBOARD_ID || '2520647';

  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const notifyFailure = args.includes('--notify-failure');
  const hoursArg = args.find((a) => a.startsWith('--hours='));
  const errorFileArg = args.find((a) => a.startsWith('--error-file='));
  const runUrlArg = args.find((a) => a.startsWith('--run-url='));
  const HOURS = Math.max(1, Math.min(720, Number(hoursArg?.split('=')[1] ?? 24) || 24));
  const dateLabel = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });

  if (notifyFailure) {
    const errorFile = errorFileArg ? errorFileArg.slice('--error-file='.length).trim() : '';
    const runUrl = runUrlArg ? runUrlArg.slice('--run-url='.length).trim() : '';
    let errorText = '';
    if (errorFile && fs.existsSync(errorFile)) {
      errorText = fs.readFileSync(errorFile, 'utf8');
    }
    const text = formatPatrolFailureAlert({ hours: HOURS, dateLabel, errorText, runUrl });
    console.log(text);
    if (dryRun) return;
    if (!WEBHOOK) {
      console.log('FEISHU_PATROL_WEBHOOK_URL is not set; skipping failure alert.');
      return;
    }
    const body = await sendFeishuNotification(WEBHOOK, text, { secret: WEBHOOK_SECRET });
    console.log('Sent patrol failure alert to Feishu:', body);
    return;
  }

  if (!KEY || !PID) {
    console.error('Missing POSTHOG_PERSONAL_API_KEY or POSTHOG_PROJECT_ID');
    process.exit(1);
  }
  if (!dryRun && !WEBHOOK) {
    console.error('Missing FEISHU_PATROL_WEBHOOK_URL (or pass --dry-run)');
    process.exit(1);
  }

  async function hogql(query) {
    const res = await fetch(`${HOST}/api/projects/${PID}/query/`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query: { kind: 'HogQLQuery', query } }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(`PostHog query failed (${res.status}): ${JSON.stringify(data)}`);
    }
    return data?.results ?? [];
  }

  const queries = buildPatrolQueries(HOURS);
  const [
    overviewRows,
    turnRows,
    turnsByRuntimeRows,
    errorTopRows,
    agentConnectionAnomalyRows,
    unansweredTurnRows,
    internalLeakRows,
    permissionRows,
    frictionRows,
    warningTopRows,
    scheduledRows,
    accountLoginRows,
    agentLoginRows,
  ] = await Promise.all([
    hogql(queries.overview),
    hogql(queries.turns),
    hogql(queries.turnsByRuntime),
    hogql(queries.errorTop),
    hogql(queries.agentConnectionAnomalies),
    hogql(queries.unansweredTurns),
    hogql(queries.internalLeakErrors),
    hogql(queries.permissions),
    hogql(queries.friction),
    hogql(queries.warnings),
    hogql(queries.scheduled),
    hogql(queries.accountLogin),
    hogql(queries.agentLogin),
  ]);

  const text = formatPatrolDigest({
    hours: HOURS,
    dateLabel,
    host: HOST,
    projectId: PID,
    dashboardId: DASHBOARD_ID,
    overviewRows,
    turnRows,
    turnsByRuntimeRows,
    errorTopRows,
    agentConnectionAnomalyRows,
    unansweredTurnRows,
    internalLeakRows,
    permissionRows,
    frictionRows,
    warningTopRows,
    scheduledRows,
    accountLoginRows,
    agentLoginRows,
  });

  if (dryRun) {
    console.log(text);
    return;
  }

  const body = await sendFeishuNotification(WEBHOOK, text, { secret: WEBHOOK_SECRET });
  console.log('Sent daily patrol to Feishu:', body);
  console.log('\n--- Preview ---\n' + text);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
