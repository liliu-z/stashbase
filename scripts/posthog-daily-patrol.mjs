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

function sanitizeSingleLine(text, maxLen = 90) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function buildPatrolQueries(hours = 24) {
  const safeHours = Math.max(1, Math.min(720, Math.trunc(Number(hours) || 24)));
  const windowSql = `timestamp >= now() - INTERVAL ${safeHours} HOUR`;
  return {
    overview: `
      SELECT
        uniqExactIf(properties.installation_id, event IN ('app_active', 'document_engaged', 'agent_turn_started')) AS active_installs,
        uniqExactIf(properties.installation_id, event = 'application_error' AND coalesce(properties.operation, '') != 'app-update') AS product_error_installs,
        sumIf(coalesce(toInt(properties.occurrences), 1), event = 'application_error' AND coalesce(properties.operation, '') != 'app-update') AS product_error_events,
        uniqExactIf(properties.installation_id, event = 'server_start_failed' OR (event = 'application_error' AND coalesce(properties.operation, '') = 'startup')) AS start_failed_installs,
        uniqExactIf(properties.installation_id, (event = 'application_error' AND coalesce(properties.operation, '') = 'app-update') OR (event = 'application_warning' AND coalesce(properties.operation, '') IN ('app-update', 'http.account'))) AS network_noise_installs,
        sumIf(coalesce(toInt(properties.occurrences), 1), (event = 'application_error' AND coalesce(properties.operation, '') = 'app-update') OR (event = 'application_warning' AND coalesce(properties.operation, '') IN ('app-update', 'http.account'))) AS network_noise_events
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
    // Product errors only: exclude app-update network/CDN jitter so real bugs stay visible.
    errorTop: `
      SELECT
        coalesce(properties.source, '') AS source,
        coalesce(properties.operation, '') AS operation,
        coalesce(properties.runtime, '') AS runtime,
        coalesce(properties.diagnostic.code, '') AS code,
        left(coalesce(properties.diagnostic.message, ''), 120) AS msg,
        uniqExact(properties.installation_id) AS installs,
        sum(coalesce(toInt(properties.occurrences), 1)) AS total,
        arrayStringConcat(arraySlice(arrayFilter(x -> x != '', groupUniqArray(coalesce(properties.context.runtime_version, ''))), 1, 2), ',') AS rt_ver
      FROM events
      WHERE event = 'application_error'
        AND coalesce(properties.operation, '') != 'app-update'
        AND properties.app_distribution = 'packaged'
        AND ${windowSql}
      GROUP BY source, operation, runtime, code, msg
      ORDER BY installs DESC, total DESC
      LIMIT 6
    `,
    networkNoise: `
      SELECT
        coalesce(properties.operation, '') AS operation,
        uniqExact(properties.installation_id) AS installs,
        sum(coalesce(toInt(properties.occurrences), 1)) AS total
      FROM events
      WHERE properties.app_distribution = 'packaged'
        AND ${windowSql}
        AND (
          (event = 'application_error' AND coalesce(properties.operation, '') = 'app-update')
          OR (event = 'application_warning' AND coalesce(properties.operation, '') IN ('app-update', 'http.account'))
        )
      GROUP BY operation
      ORDER BY installs DESC, total DESC
      LIMIT 5
    `,
    // Non-crash Agent behavioral anomalies:
    // 1) Pre-turn / connection-level Agent failures (e.g. empty-session resume refusal)
    agentConnectionAnomalies: `
      SELECT
        coalesce(properties.runtime, 'unknown') AS runtime,
        left(coalesce(properties.diagnostic.message, ''), 120) AS msg,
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
    // 3) Contract violation: internal AppData/ENOENT/SQLITE prose leaked into non-startup application_error
    internalLeakErrors: `
      SELECT
        coalesce(properties.source, '') AS source,
        coalesce(properties.operation, '') AS operation,
        coalesce(properties.runtime, '') AS runtime,
        left(coalesce(properties.diagnostic.message, ''), 120) AS msg,
        uniqExact(properties.installation_id) AS installs,
        sum(coalesce(toInt(properties.occurrences), 1)) AS total
      FROM events
      WHERE event = 'application_error'
        AND coalesce(properties.operation, '') != 'startup'
        AND properties.app_distribution = 'packaged'
        AND ${windowSql}
        AND match(coalesce(properties.diagnostic.message, ''), '(?i)(ENOENT|SQLITE_|AppData|Application Support|chat[.]json|session[.]jsonl)')
      GROUP BY source, operation, runtime, msg
      ORDER BY installs DESC, total DESC
      LIMIT 5
    `,
    permissionCardSummary: `
      SELECT
        countIf(coalesce(properties.decision, '') = 'card_shown') AS card_shown_cnt,
        uniqExactIf(properties.turn_id, coalesce(properties.decision, '') = 'card_shown' AND coalesce(properties.turn_id, '') != '') AS card_shown_turns,
        uniqExactIf(properties.installation_id, coalesce(properties.decision, '') = 'card_shown') AS card_shown_installs
      FROM events
      WHERE event = 'agent_permission_result'
        AND properties.app_distribution = 'packaged'
        AND ${windowSql}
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
      LIMIT 50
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
        AND coalesce(properties.operation, '') NOT IN ('app-update', 'http.account')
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
    accountLoginSummary: `
      SELECT
        method,
        count() AS tried_installs,
        countIf(has_success = 1) AS succeeded_installs,
        countIf(has_success = 0 AND has_failed = 1) AS failed_installs,
        countIf(has_success = 0 AND has_failed = 0 AND has_cancelled = 1) AS cancelled_installs,
        countIf(has_success = 0 AND has_failed = 0 AND has_cancelled = 0) AS unfinished_installs
      FROM (
        SELECT
          coalesce(properties.method, 'unknown') AS method,
          coalesce(properties.installation_id, '') AS install_id,
          max(if(event = 'account_login_result' AND coalesce(properties.outcome, '') = 'success', 1, 0)) AS has_success,
          max(if(event = 'account_login_result' AND coalesce(properties.outcome, '') = 'failed', 1, 0)) AS has_failed,
          max(if(event = 'account_login_result' AND coalesce(properties.outcome, '') = 'cancelled', 1, 0)) AS has_cancelled
        FROM events
        WHERE event IN ('account_login_started', 'account_login_result')
          AND properties.app_distribution = 'packaged'
          AND ${windowSql}
        GROUP BY method, install_id
      )
      GROUP BY method
      ORDER BY tried_installs DESC, method ASC
      LIMIT 10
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
    agentLoginSummary: `
      SELECT
        runtime,
        count() AS tried_installs,
        countIf(has_success = 1) AS succeeded_installs,
        countIf(has_success = 0 AND has_failed = 1) AS failed_installs,
        countIf(has_success = 0 AND has_failed = 0 AND has_cancelled = 1) AS cancelled_installs,
        countIf(has_success = 0 AND has_failed = 0 AND has_cancelled = 0) AS unfinished_installs
      FROM (
        SELECT
          coalesce(properties.runtime, 'unknown') AS runtime,
          coalesce(properties.installation_id, '') AS install_id,
          max(if(event = 'agent_setup_result' AND coalesce(properties.outcome, '') = 'success', 1, 0)) AS has_success,
          max(if(event = 'agent_setup_result' AND coalesce(properties.outcome, '') = 'failed', 1, 0)) AS has_failed,
          max(if(event = 'agent_setup_result' AND coalesce(properties.outcome, '') = 'cancelled', 1, 0)) AS has_cancelled
        FROM events
        WHERE (
            (event = 'agent_setup_result' AND properties.stage = 'login')
            OR (
              event = 'agent_setup_stage'
              AND coalesce(properties.context.action, '') = 'login'
              AND coalesce(properties.outcome, '') = 'started'
            )
          )
          AND coalesce(properties.runtime, '') != 'stashbase'
          AND properties.app_distribution = 'packaged'
          AND ${windowSql}
        GROUP BY runtime, install_id
      )
      GROUP BY runtime
      ORDER BY tried_installs DESC, runtime ASC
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

function summarizePermissions(permissionRows = [], permissionCardSummaryRows = []) {
  let cardShown = 0;
  let cardApproved = 0;
  let cardDenied = 0;
  let cardCancelled = 0;
  let cardTimeout = 0;
  let policyDeny = 0;
  let reviewFailed = 0;
  const shownByReason = new Map();

  for (const [decision, reason, cnt] of permissionRows) {
    const n = Number(cnt ?? 0);
    const r = reason || 'other';
    if (decision === 'card_shown') {
      cardShown += n;
      shownByReason.set(r, (shownByReason.get(r) ?? 0) + n);
    } else if (decision === 'card_allow' || decision === 'card_allow_session' || decision === 'card_switch_turbo') {
      cardApproved += n;
    } else if (decision === 'card_deny') {
      cardDenied += n;
    } else if (decision === 'card_cancelled') {
      cardCancelled += n;
    } else if (decision === 'card_timeout') {
      cardTimeout += n;
    } else if (decision === 'policy_deny') {
      policyDeny += n;
    } else if (decision === 'review_timeout' || decision === 'review_failed') {
      reviewFailed += n;
    }
  }

  const [summaryShownCnt = 0, summaryShownTurns = 0, summaryShownInstalls = 0] =
    permissionCardSummaryRows[0] ?? [];
  const totalCardShown = Math.max(cardShown, Number(summaryShownCnt ?? 0));
  const cardShownTurns = Number(summaryShownTurns ?? 0);
  const cardShownInstalls = Number(summaryShownInstalls ?? 0);
  const shownReasons = [...shownByReason.entries()].sort((a, b) => b[1] - a[1]);

  return {
    cardShown: totalCardShown,
    cardShownTurns,
    cardShownInstalls,
    cardApproved,
    cardDenied,
    cardCancelled,
    cardTimeout,
    policyDeny,
    reviewFailed,
    shownReasons,
  };
}

function aggregateTurnsByRuntime(turnsByRuntimeRows = []) {
  const byRuntime = new Map();
  for (const [runtime, outcome, cnt] of turnsByRuntimeRows) {
    const bucket = byRuntime.get(runtime) ?? {
      total: 0,
      success: 0,
      failed: 0,
      interrupted: 0,
      cancelled: 0,
      blocked: 0,
    };
    const n = Number(cnt ?? 0);
    bucket.total += n;
    if (outcome in bucket) bucket[outcome] += n;
    byRuntime.set(runtime, bucket);
  }
  return byRuntime;
}

export function evaluatePatrolHighlights({
  startFailed = 0,
  totalTurns = 0,
  turnsByRuntime = new Map(),
  errorTopRows = [],
  agentConnectionAnomalyRows = [],
  unansweredTurnRows = [],
  internalLeakRows = [],
  permissionStats = summarizePermissions([]),
  accountLoginSummaryRows = [],
  agentLoginSummaryRows = [],
} = {}) {
  const reds = [];
  const yellows = [];

  for (const [runtime, stats] of turnsByRuntime) {
    if (stats.failed <= 0 && stats.interrupted < 2) continue;
    const failRate = stats.total ? stats.failed / stats.total : 0;
    if (stats.total >= 5 && failRate >= 0.15) {
      reds.push(`${runtime} 轮次失败率 ${fmtPct(stats.failed, stats.total)}（${stats.failed}/${stats.total} 失败）`);
    } else if (stats.failed > 0) {
      yellows.push(`${runtime} 轮次失败 ${stats.failed}/${stats.total}（${fmtPct(stats.failed, stats.total)}）`);
    } else if (stats.interrupted >= 2) {
      yellows.push(`${runtime} 轮次异常中断 ${stats.interrupted}/${stats.total}`);
    }
  }

  if (startFailed >= 2) {
    reds.push(`本地服务启动失败/超时 ${startFailed}人`);
  } else if (startFailed === 1) {
    yellows.push(`本地服务启动失败/超时 1人`);
  }

  const checkLoginFailures = (labelPrefix, rows) => {
    for (const [name, tried, , failed] of rows) {
      const t = Number(tried ?? 0);
      const f = Number(failed ?? 0);
      if (f <= 0) continue;
      const rate = t ? f / t : 0;
      const text = `${labelPrefix}(${name}) 登录失败 ${f}/${t}人 (${fmtPct(f, t)})`;
      if (f >= 2 || (t >= 5 && rate >= 0.2)) reds.push(text);
      else yellows.push(text);
    }
  };
  checkLoginFailures('账号', accountLoginSummaryRows);
  checkLoginFailures('Agent', agentLoginSummaryRows);

  if (internalLeakRows.length) {
    const leakInstalls = internalLeakRows.reduce((acc, r) => acc + Number(r[4] ?? 0), 0);
    reds.push(`内部路径/原始错误泄漏 ${internalLeakRows.length} 类（${leakInstalls}人）`);
  }

  for (const [runtime, msg, installs, total] of agentConnectionAnomalyRows) {
    yellows.push(`${runtime} 建连/会话异常（${installs}人/${total}次）: ${sanitizeSingleLine(msg, 60) || '(no message)'}`);
  }

  const unansweredTotal = unansweredTurnRows.reduce((acc, r) => acc + Number(r[3] ?? 0), 0);
  if (unansweredTotal >= 3) {
    yellows.push(`无响应放弃轮次 ${unansweredTotal}次`);
  }

  if (permissionStats.cardTimeout >= 2 || permissionStats.reviewFailed >= 2) {
    reds.push(`权限审批异常：超时 ${permissionStats.cardTimeout}次 · 评审失败 ${permissionStats.reviewFailed}次`);
  } else if (permissionStats.cardTimeout > 0 || permissionStats.reviewFailed > 0) {
    yellows.push(`权限审批异常：超时 ${permissionStats.cardTimeout}次 · 评审失败 ${permissionStats.reviewFailed}次`);
  }

  if (totalTurns >= 10 && permissionStats.cardShown > 0) {
    const turnInterruptRate = permissionStats.cardShownTurns / totalTurns;
    const cardsPerTurn = permissionStats.cardShown / totalTurns;
    if (turnInterruptRate >= 0.35 || cardsPerTurn >= 0.6) {
      const turnNote = permissionStats.cardShownTurns > 0
        ? `${permissionStats.cardShownTurns} 轮触发/${fmtPct(permissionStats.cardShownTurns, totalTurns)}`
        : `均值 ${cardsPerTurn.toFixed(2)}次/轮`;
      yellows.push(`权限弹卡偏频：${totalTurns} 轮对话弹卡 ${permissionStats.cardShown}次（${turnNote}）`);
    }
  }

  for (const [source, op, rt, code, , installs, total] of errorTopRows) {
    if (Number(installs ?? 0) < 3) continue;
    if (op === 'startup') continue;
    const tag = [source, op, rt, code].filter(Boolean).join('/');
    yellows.push(`高频产品报错 ${tag}（${installs}人/${total}次）`);
  }

  const verdict = reds.length > 0 ? 'red' : yellows.length > 0 ? 'yellow' : 'green';
  return { verdict, reds, yellows };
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
  networkNoiseRows = [],
  agentConnectionAnomalyRows = [],
  unansweredTurnRows = [],
  internalLeakRows = [],
  permissionCardSummaryRows = [],
  permissionRows = [],
  frictionRows = [],
  warningTopRows = [],
  scheduledRows = [],
  accountLoginSummaryRows = [],
  accountLoginRows = [],
  agentLoginSummaryRows = [],
  agentLoginRows = [],
}) {
  const [
    activeInstalls = 0,
    productErrorInstalls = 0,
    productErrorEvents = 0,
    startFailed = 0,
    networkNoiseInstalls = 0,
    networkNoiseEvents = 0,
  ] = overviewRows[0] ?? [];

  const totalTurns = turnRows.reduce((acc, row) => acc + Number(row[1] ?? 0), 0);
  const turnMap = Object.fromEntries(turnRows.map(([outcome, cnt]) => [outcome, Number(cnt)]));
  const turnsByRuntime = aggregateTurnsByRuntime(turnsByRuntimeRows);
  const permissionStats = summarizePermissions(permissionRows, permissionCardSummaryRows);

  const { verdict, reds, yellows } = evaluatePatrolHighlights({
    startFailed: Number(startFailed ?? 0),
    totalTurns,
    turnsByRuntime,
    errorTopRows,
    agentConnectionAnomalyRows,
    unansweredTurnRows,
    internalLeakRows,
    permissionStats,
    accountLoginSummaryRows,
    agentLoginSummaryRows,
  });

  const verdictBanner =
    verdict === 'red'
      ? '🔴 [StashBase 每日健康巡检 · 有异常]'
      : verdict === 'yellow'
        ? '🟡 [StashBase 每日健康巡检 · 有关注项]'
        : '🟢 [StashBase 每日健康巡检 · 正常]';

  const lines = [`${verdictBanner} 过去 ${hours} 小时（${dateLabel}）`];

  const allHighlights = [
    ...reds.map((item) => `• 🔴 ${item}`),
    ...yellows.map((item) => `• 🟡 ${item}`),
  ];
  if (allHighlights.length) {
    lines.push('', '🎯 今日需关注');
    lines.push(...allHighlights.slice(0, 6));
    if (allHighlights.length > 6) {
      lines.push(`• …其余 ${allHighlights.length - 6} 项见下方明细`);
    }
  } else {
    lines.push('• 核心链路无明显异常。');
  }

  const totalFailed = turnMap.failed ?? 0;
  const totalSuccess = turnMap.success ?? 0;
  const turnExtras = [];
  if (turnMap.blocked) turnExtras.push(`拦截 ${turnMap.blocked}`);
  if (turnMap.interrupted) turnExtras.push(`中断 ${turnMap.interrupted}`);
  if (turnMap.cancelled) turnExtras.push(`取消 ${turnMap.cancelled}`);
  const turnSummary = totalTurns
    ? `共 ${totalTurns} 轮 · 失败 ${totalFailed} (${fmtPct(totalFailed, totalTurns)}) · 成功 ${fmtPct(totalSuccess, totalTurns)}${turnExtras.length ? `（${turnExtras.join(' · ')}）` : ''}`
    : '无数据';

  const productErrorRate = activeInstalls ? ` (${fmtPct(Number(productErrorInstalls), Number(activeInstalls))})` : '';
  lines.push(
    '',
    `📊 核心概览（活跃安装 ${activeInstalls}）`,
    `• 产品报错: ${productErrorInstalls}人${productErrorRate}（${productErrorEvents}次）| 启动失败/超时: ${startFailed}人`,
    `• Agent 轮次: ${turnSummary}`,
  );

  if (turnsByRuntime.size) {
    for (const [runtime, stats] of turnsByRuntime) {
      const rtExtras = [];
      if (stats.interrupted) rtExtras.push(`中断 ${stats.interrupted}`);
      if (stats.cancelled) rtExtras.push(`取消 ${stats.cancelled}`);
      if (stats.blocked) rtExtras.push(`拦截 ${stats.blocked}`);
      lines.push(
        `  - ${runtime}: ${stats.total} 轮 · 失败 ${stats.failed} (${fmtPct(stats.failed, stats.total)}) · 成功 ${fmtPct(stats.success, stats.total)}${rtExtras.length ? ` · ${rtExtras.join(' · ')}` : ''}`,
      );
    }
  }

  if (permissionStats.cardShown > 0 || permissionStats.policyDeny > 0 || permissionStats.reviewFailed > 0) {
    const headlinePrefix = totalTurns > 0
      ? `${totalTurns} 轮对话弹卡 ${permissionStats.cardShown}次`
      : `弹卡 ${permissionStats.cardShown}次`;
    const metaParts = [];
    if (permissionStats.cardShownTurns > 0 && totalTurns > 0) {
      metaParts.push(`${permissionStats.cardShownTurns} 轮触发/${fmtPct(permissionStats.cardShownTurns, totalTurns)}`);
    } else if (permissionStats.cardShown > 0 && totalTurns > 0) {
      metaParts.push(`均值 ${(permissionStats.cardShown / totalTurns).toFixed(2)}次/轮`);
    }
    if (permissionStats.cardShownInstalls > 0) metaParts.push(`${permissionStats.cardShownInstalls}人`);
    if (permissionStats.cardShown > 0) {
      metaParts.push(`通过 ${permissionStats.cardApproved}/${permissionStats.cardShown}`);
    }
    if (permissionStats.cardDenied > 0) metaParts.push(`拒绝 ${permissionStats.cardDenied}次`);
    if (permissionStats.cardTimeout > 0) metaParts.push(`超时 ${permissionStats.cardTimeout}次`);
    if (permissionStats.policyDeny > 0) metaParts.push(`策略拦截 ${permissionStats.policyDeny}次`);
    if (permissionStats.reviewFailed > 0) metaParts.push(`评审异常 ${permissionStats.reviewFailed}次`);
    lines.push(`• 权限弹卡频率: ${headlinePrefix}${metaParts.length ? `（${metaParts.join(' · ')}）` : ''}`);
    if (permissionStats.shownReasons.length) {
      lines.push(
        `  - 弹卡来源: ${permissionStats.shownReasons.slice(0, 5).map(([r, n]) => `${r} ${n}`).join(' · ')}`,
      );
    }
  }

  const formatLoginFunnelLine = (prefix, tried, succeeded, failed, cancelled, unfinished) => {
    const t = Number(tried ?? 0);
    const s = Number(succeeded ?? 0);
    const f = Number(failed ?? 0);
    const c = Number(cancelled ?? 0);
    const u = Number(unfinished ?? 0);
    const parts = [
      `${t}人尝试`,
      `失败 ${f}人 (${fmtPct(f, t)})`,
      `成功 ${s}人`,
    ];
    if (c > 0) parts.push(`取消 ${c}人`);
    if (u > 0) parts.push(`未完成 ${u}人`);
    return `• ${prefix}: ${parts.join(' · ')}`;
  };

  const groupFailureDetails = (rows) => {
    const byKey = new Map();
    for (const [key, outcome, qualifier, cnt, installs] of rows) {
      if (outcome !== 'failed') continue;
      const label = [outcome, qualifier].filter(Boolean).join('/');
      const list = byKey.get(key) ?? [];
      list.push(`${label} ${cnt}次/${installs}人`);
      byKey.set(key, list);
    }
    return byKey;
  };

  const hasLoginData =
    accountLoginSummaryRows.length ||
    agentLoginSummaryRows.length ||
    accountLoginRows.length ||
    agentLoginRows.length;

  lines.push('', `🔐 登录健康度（按失败率 · 取消视为可接受）`);
  if (hasLoginData) {
    if (accountLoginSummaryRows.length) {
      const accountFailures = groupFailureDetails(accountLoginRows);
      for (const [method, tried, succeeded, failed, cancelled, unfinished] of accountLoginSummaryRows) {
        lines.push(formatLoginFunnelLine(`账号(${method})`, tried, succeeded, failed, cancelled, unfinished));
        const details = accountFailures.get(method);
        if (details?.length) {
          const suffix = Number(failed ?? 0) === 0 ? '（均已重试成功）' : '';
          lines.push(`  - 失败明细: ${details.join('；')}${suffix}`);
        }
      }
    } else {
      for (const [method, outcome, reason, cnt, installs] of accountLoginRows) {
        const label = [outcome, reason].filter(Boolean).join('/');
        lines.push(`• 账号(${method}) · ${label}: ${cnt}次 / ${installs}人`);
      }
    }

    if (agentLoginSummaryRows.length) {
      const agentFailures = groupFailureDetails(agentLoginRows);
      for (const [runtime, tried, succeeded, failed, cancelled, unfinished] of agentLoginSummaryRows) {
        lines.push(formatLoginFunnelLine(`Agent(${runtime})`, tried, succeeded, failed, cancelled, unfinished));
        const details = agentFailures.get(runtime);
        if (details?.length) {
          const suffix = Number(failed ?? 0) === 0 ? '（均已重试成功）' : '';
          lines.push(`  - 失败明细: ${details.join('；')}${suffix}`);
        }
      }
    } else {
      for (const [runtime, outcome, failureStage, cnt, installs] of agentLoginRows) {
        const label = [outcome, failureStage].filter(Boolean).join('/');
        lines.push(`• Agent(${runtime}) · ${label}: ${cnt}次 / ${installs}人`);
      }
    }
  } else {
    lines.push('• 暂无登录事件');
  }

  lines.push('', `🔥 产品 Top 报错（已排除更新/断网噪音）`);
  if (!errorTopRows.length) {
    lines.push('• 无产品报错 🎉');
  } else {
    for (const [source, op, rt, code, msg, installs, total, rtVer] of errorTopRows) {
      const tag = [source, op, rt, rtVer ? `v${rtVer}` : '', code].filter(Boolean).join('/');
      lines.push(`• [${installs}人/${total}次] ${tag}: ${sanitizeSingleLine(msg, 90) || '(no message)'}`);
    }
  }

  if (agentConnectionAnomalyRows.length || unansweredTurnRows.length || internalLeakRows.length) {
    lines.push('', `🧭 Agent 行为异常信号`);
    for (const [runtime, msg, installs, total] of agentConnectionAnomalyRows) {
      lines.push(`• [建连/会话异常] ${runtime} (${installs}人/${total}次): ${sanitizeSingleLine(msg, 90) || '(no message)'}`);
    }
    for (const [runtime, outcome, lastStage, cnt, installs] of unansweredTurnRows) {
      lines.push(`• [无响应放弃] ${runtime} ${outcome}@${lastStage}: ${cnt}次 / ${installs}人`);
    }
    for (const [source, op, rt, msg, installs, total] of internalLeakRows) {
      const tag = [source, op, rt].filter(Boolean).join('/');
      lines.push(`• [内部路径/原始错误泄漏] ${tag} (${installs}人/${total}次): ${sanitizeSingleLine(msg, 90)}`);
    }
  }

  if (frictionRows.length) {
    lines.push('', `⚡ 体验摩擦 & 协议漂移（agent_turn_friction）`);
    for (const [kind, rt, cnt, installs] of frictionRows) {
      lines.push(`• ${kind}${rt ? ` (${rt})` : ''}: ${cnt}次 / ${installs}人`);
    }
  }

  if (warningTopRows.length) {
    lines.push('', `⚠️ 产品高频预期拒绝（Top 5）`);
    for (const [op, rt, code, toolKind, installs, total] of warningTopRows) {
      const tag = [op, rt, code, toolKind].filter(Boolean).join('/');
      lines.push(`• [${installs}人/${total}次] ${tag}`);
    }
  }

  if (scheduledRows.length) {
    lines.push('', `⏰ 定时任务（scheduled_task_run_result）`);
    for (const [outcome, reason, cnt] of scheduledRows) {
      lines.push(`• ${outcome}${reason ? ` (${reason})` : ''}: ${cnt}次`);
    }
  }

  if (networkNoiseRows.length || Number(networkNoiseEvents) > 0) {
    const noiseSummary = networkNoiseRows.length
      ? networkNoiseRows.map(([op, installs, total]) => `${op} ${installs}人/${total}次`).join(' · ')
      : `${networkNoiseInstalls}人/${networkNoiseEvents}次`;
    lines.push('', `🌐 更新与网络抖动（参考，不计入异常）: ${noiseSummary}`);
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
    networkNoiseRows,
    agentConnectionAnomalyRows,
    unansweredTurnRows,
    internalLeakRows,
    permissionCardSummaryRows,
    permissionRows,
    frictionRows,
    warningTopRows,
    scheduledRows,
    accountLoginSummaryRows,
    accountLoginRows,
    agentLoginSummaryRows,
    agentLoginRows,
  ] = await Promise.all([
    hogql(queries.overview),
    hogql(queries.turns),
    hogql(queries.turnsByRuntime),
    hogql(queries.errorTop),
    hogql(queries.networkNoise),
    hogql(queries.agentConnectionAnomalies),
    hogql(queries.unansweredTurns),
    hogql(queries.internalLeakErrors),
    hogql(queries.permissionCardSummary),
    hogql(queries.permissions),
    hogql(queries.friction),
    hogql(queries.warnings),
    hogql(queries.scheduled),
    hogql(queries.accountLoginSummary),
    hogql(queries.accountLogin),
    hogql(queries.agentLoginSummary),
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
    networkNoiseRows,
    agentConnectionAnomalyRows,
    unansweredTurnRows,
    internalLeakRows,
    permissionCardSummaryRows,
    permissionRows,
    frictionRows,
    warningTopRows,
    scheduledRows,
    accountLoginSummaryRows,
    accountLoginRows,
    agentLoginSummaryRows,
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
