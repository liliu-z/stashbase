#!/usr/bin/env node
/**
 * Daily PostHog health & friction patrol digest for packaged StashBase builds.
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

const HOST = (process.env.POSTHOG_HOST || 'https://us.posthog.com').replace(/\/$/, '');
const KEY = process.env.POSTHOG_PERSONAL_API_KEY;
const PID = process.env.POSTHOG_PROJECT_ID;
const WEBHOOK = process.env.FEISHU_PATROL_WEBHOOK_URL;
const DASHBOARD_ID = process.env.POSTHOG_DASHBOARD_ID || '2520647';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const hoursArg = args.find((a) => a.startsWith('--hours='));
const HOURS = Math.max(1, Math.min(720, Number(hoursArg?.split('=')[1] ?? 24) || 24));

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

function fmtPct(part, total) {
  if (!total) return '0%';
  return `${((part / total) * 100).toFixed(1)}%`;
}

async function main() {
  const windowSql = `timestamp >= now() - INTERVAL ${HOURS} HOUR`;

  const [
    overviewRows,
    turnRows,
    errorTopRows,
    permissionRows,
    frictionRows,
    warningTopRows,
    scheduledRows,
    accountLoginRows,
    agentLoginRows,
  ] = await Promise.all([
    hogql(`
      SELECT
        uniqExactIf(properties.installation_id, event IN ('app_active', 'document_engaged', 'agent_turn_started')) AS active_installs,
        uniqExactIf(properties.installation_id, event = 'application_error') AS error_installs,
        sumIf(coalesce(toInt(properties.occurrences), 1), event = 'application_error') AS error_events,
        uniqExactIf(properties.installation_id, event = 'server_start_failed') AS start_failed_installs,
        uniqExactIf(properties.installation_id, event = 'application_warning') AS warning_installs
      FROM events
      WHERE properties.app_distribution = 'packaged' AND ${windowSql}
    `),
    hogql(`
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
    `),
    hogql(`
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
    `),
    hogql(`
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
    `),
    hogql(`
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
    `),
    hogql(`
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
    `),
    hogql(`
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
    `),
    hogql(`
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
    `),
    hogql(`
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
    `),
  ]);

  const [activeInstalls = 0, errorInstalls = 0, errorEvents = 0, startFailed = 0, warningInstalls = 0] =
    overviewRows[0] ?? [];

  const totalTurns = turnRows.reduce((acc, row) => acc + Number(row[1] ?? 0), 0);
  const turnMap = Object.fromEntries(turnRows.map(([outcome, cnt]) => [outcome, Number(cnt)]));
  const turnSummary = totalTurns
    ? `共 ${totalTurns} 轮（成功 ${fmtPct(turnMap.success ?? 0, totalTurns)} · 失败 ${turnMap.failed ?? 0} · 拦截 ${turnMap.blocked ?? 0} · 中断 ${turnMap.interrupted ?? 0} · 取消 ${turnMap.cancelled ?? 0}）`
    : '无数据';

  const dateLabel = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  const lines = [
    `[StashBase 每日健康巡检] 过去 ${HOURS} 小时（${dateLabel}）`,
    '',
    `📊 核心概览（packaged）`,
    `• 活跃安装: ${activeInstalls} | 报错安装: ${errorInstalls}（${errorEvents} 次）| 启动失败: ${startFailed} | 预警安装: ${warningInstalls}`,
    `• Agent 轮次: ${turnSummary}`,
  ];

  lines.push('', `🔥 Top 报错（application_error）`);
  if (!errorTopRows.length) {
    lines.push('• 无报错 🎉');
  } else {
    for (const [source, op, rt, code, msg, installs, total, rtVer] of errorTopRows) {
      const tag = [source, op, rt, rtVer ? `v${rtVer}` : '', code].filter(Boolean).join('/');
      lines.push(`• [${installs}人/${total}次] ${tag}: ${msg || '(no message)'}`);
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

  lines.push('', `🔗 看板详情: ${HOST}/project/${PID}/dashboard/${DASHBOARD_ID}`);
  const text = lines.join('\n');

  if (dryRun) {
    console.log(text);
    return;
  }

  const res = await fetch(WEBHOOK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ msg_type: 'text', content: { text } }),
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`Feishu webhook failed (${res.status}): ${body}`);
  }
  let parsed = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Non-JSON 2xx response; treat as accepted.
  }
  const apiCode = parsed?.code ?? parsed?.StatusCode;
  if (typeof apiCode === 'number' && apiCode !== 0) {
    throw new Error(`Feishu webhook rejected message (code=${apiCode}): ${body}`);
  }
  console.log('Sent daily patrol to Feishu:', res.status, body);
  console.log('\n--- Preview ---\n' + text);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
