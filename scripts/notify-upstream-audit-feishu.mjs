#!/usr/bin/env node
/**
 * Formats upstream CLI & external-surface audit JSON artifacts into a concise
 * Feishu custom-bot message with an explicit status verdict (有问题 / 有预警 / 无问题)
 * and posts it to `FEISHU_PATROL_WEBHOOK_URL`.
 *
 * Env:
 *   FEISHU_UPSTREAM_AUDIT_WEBHOOK_URL  Dedicated Feishu webhook URL (falls back to FEISHU_PATROL_WEBHOOK_URL)
 *   FEISHU_PATROL_WEBHOOK_URL          Fallback Feishu custom bot webhook URL
 *   FEISHU_UPSTREAM_AUDIT_WEBHOOK_SECRET / FEISHU_PATROL_WEBHOOK_SECRET  Optional signing secret
 *
 * Flags:
 *   --external <path>             Path to external-surfaces.json
 *   --agents <path>               Path to upstream-agents.json
 *   --external-result <status>    GitHub Actions job result (success|failure|cancelled|skipped)
 *   --agents-result <status>      GitHub Actions job result (success|failure|cancelled|skipped)
 *   --event <name>                Trigger event (schedule|workflow_dispatch|workflow_call)
 *   --run-url <url>               GitHub Actions run URL
 *   --dry-run                     Print message to stdout instead of posting
 *   --require-webhook             Exit nonzero if FEISHU_PATROL_WEBHOOK_URL is unset
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const MAX_DETAIL_LEN = 160;
const MAX_ISSUES_SHOWN = 15;

function truncate(text, limit = MAX_DETAIL_LEN) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit - 1)}…`;
}

function readJsonOptional(filePath) {
  if (!filePath) return { data: null, error: '未提供报告路径' };
  if (!fs.existsSync(filePath)) return { data: null, error: '未生成巡检报告文件' };
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return { data: null, error: '巡检报告文件为空' };
    return { data: JSON.parse(raw), error: null };
  } catch (error) {
    return {
      data: null,
      error: `巡检报告 JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function formatEventLabel(eventName) {
  switch (eventName) {
    case 'schedule':
      return '每日定时';
    case 'workflow_call':
      return '发版前门禁';
    case 'workflow_dispatch':
      return '手动触发';
    default:
      return eventName || 'CI';
  }
}

function formatRuntimeName(id) {
  switch (String(id || '').toLowerCase()) {
    case 'claude':
      return 'Claude';
    case 'codex':
      return 'Codex';
    case 'antigravity':
      return 'Antigravity';
    default:
      return String(id || 'Unknown');
  }
}

function isJobProblem(result) {
  return result === 'failure' || result === 'cancelled' || result === 'timed_out';
}

/**
 * Pure digest builder. Always includes `StashBase` in the headline so Feishu
 * custom-bot keyword verification (`StashBase`) passes reliably.
 */
export function formatAuditDigest({
  externalReport = null,
  externalError = null,
  externalJobResult = 'success',
  agentsReport = null,
  agentsError = null,
  agentsJobResult = 'success',
  eventName = 'schedule',
  runUrl = '',
  now = new Date(),
} = {}) {
  const problems = [];
  const warnings = [];

  // 1. Evaluate external surfaces
  let externalSummaryLine = '';
  if (isJobProblem(externalJobResult)) {
    problems.push(`[外部依赖] CI 任务异常退出 (${externalJobResult})`);
  }
  const externalChecks = Array.isArray(externalReport?.checks) ? externalReport.checks : null;
  if (!externalChecks) {
    if (externalJobResult !== 'skipped') {
      const reason = externalError || '缺少外部依赖巡检结果';
      problems.push(`[外部依赖] ${reason}`);
      externalSummaryLine = `• ❌ 异常（${reason}）`;
    } else {
      externalSummaryLine = '• ⏭️ 已跳过';
    }
  } else {
    let pass = 0;
    let warn = 0;
    let fail = 0;
    let skip = 0;
    for (const check of externalChecks) {
      if (check.status === 'fail') {
        fail += 1;
        problems.push(`[外部依赖] ${check.name}: ${truncate(check.detail)}`);
      } else if (check.status === 'warn') {
        warn += 1;
        warnings.push(`[外部依赖] ${check.name}: ${truncate(check.detail)}`);
      } else if (check.status === 'skip') {
        skip += 1;
      } else {
        pass += 1;
      }
    }
    if (fail > 0) {
      externalSummaryLine = `• ❌ 有问题（${fail} 项失败 / ${pass} 项通过${warn ? ` / ${warn} 项预警` : ''}）`;
    } else if (warn > 0) {
      externalSummaryLine = `• ⚠️ 有预警（${warn} 项预警 / ${pass} 项通过）`;
    } else {
      externalSummaryLine = `• ✅ 全部正常（${pass} 项通过${skip ? `，${skip} 项跳过` : ''}）`;
    }
  }

  // 2. Evaluate upstream Agent CLIs
  const agentLines = [];
  if (isJobProblem(agentsJobResult)) {
    problems.push(`[Agent CLI] CI 任务异常退出 (${agentsJobResult})`);
  }
  const agentReports = Array.isArray(agentsReport?.reports) ? agentsReport.reports : null;
  if (!agentReports) {
    if (agentsJobResult !== 'skipped') {
      const reason = agentsError || '缺少 Agent CLI 巡检结果';
      problems.push(`[Agent CLI] ${reason}`);
      agentLines.push(`• ❌ 异常（${reason}）`);
    } else {
      agentLines.push('• ⏭️ 已跳过');
    }
  } else {
    for (const report of agentReports) {
      const name = formatRuntimeName(report.id);
      const version = report.installedVersion || '未安装';
      const checks = Array.isArray(report.checks) ? report.checks : [];
      let pass = 0;
      let warn = 0;
      let fail = 0;
      let skip = 0;
      for (const check of checks) {
        if (check.status === 'fail') {
          fail += 1;
          problems.push(`[${name}] ${check.name}: ${truncate(check.detail)}`);
        } else if (check.status === 'warn') {
          warn += 1;
          warnings.push(`[${name}] ${check.name}: ${truncate(check.detail)}`);
        } else if (check.status === 'skip') {
          skip += 1;
        } else {
          pass += 1;
        }
      }
      if (fail > 0) {
        agentLines.push(`• ${name} (${version}): ❌ 有问题（${fail} 失败 / ${pass} 通过${warn ? ` / ${warn} 预警` : ''}）`);
      } else if (warn > 0) {
        agentLines.push(`• ${name} (${version}): ⚠️ 有预警（${warn} 预警 / ${pass} 通过${skip ? ` / ${skip} 跳过` : ''}）`);
      } else {
        agentLines.push(`• ${name} (${version}): ✅ 正常（${pass} 通过${skip ? ` / ${skip} 跳过` : ''}）`);
      }
    }
  }

  const verdict = problems.length > 0 ? 'problem' : warnings.length > 0 ? 'warning' : 'ok';
  const dateLabel = now.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });

  let headline;
  let conclusion;
  if (verdict === 'problem') {
    headline = `🔴 [有问题 · 需要处理] StashBase 上游兼容巡检（${dateLabel}）`;
    conclusion = `发现 ${problems.length} 项失败${warnings.length ? `、${warnings.length} 项预警` : ''}，请尽快排查！`;
  } else if (verdict === 'warning') {
    headline = `🟡 [有预警 · 建议关注] StashBase 上游兼容巡检（${dateLabel}）`;
    conclusion = `无阻断性问题，有 ${warnings.length} 项上游变更预警（例如新增非文件类工具），建议关注。`;
  } else {
    headline = `🟢 [无问题 · 全部正常] StashBase 上游兼容巡检（${dateLabel}）`;
    conclusion = '今日未发现上游兼容性问题，无需处理。';
  }

  const lines = [
    headline,
    `结论：${conclusion}`,
    `触发：${formatEventLabel(eventName)}`,
    '',
    '🤖 Agent CLI 最新版检查',
    ...agentLines,
    '',
    '🌐 外部接口与下载源',
    externalSummaryLine,
  ];

  const allIssues = [
    ...problems.map((item) => `• ❌ [有问题] ${item}`),
    ...warnings.map((item) => `• ⚠️ [预警] ${item}`),
  ];
  if (allIssues.length > 0) {
    lines.push('', '❗ 问题与预警明细');
    lines.push(...allIssues.slice(0, MAX_ISSUES_SHOWN));
    if (allIssues.length > MAX_ISSUES_SHOWN) {
      lines.push(`• …其余 ${allIssues.length - MAX_ISSUES_SHOWN} 项请查看下方完整日志`);
    }
  }

  if (runUrl) {
    lines.push('', `🔗 详情日志: ${runUrl}`);
  }

  return {
    verdict,
    problemCount: problems.length,
    warningCount: warnings.length,
    text: lines.join('\n'),
  };
}

export function buildFeishuPayload(text, { secret = '', timestampSec = Math.floor(Date.now() / 1000) } = {}) {
  const payload = {
    msg_type: 'text',
    content: { text },
  };
  if (secret) {
    const ts = String(timestampSec);
    const sign = crypto.createHmac('sha256', `${ts}\n${secret}`).update('').digest('base64');
    payload.timestamp = ts;
    payload.sign = sign;
  }
  return payload;
}

export async function sendFeishuNotification(webhookUrl, text, { secret = '', fetchImpl = fetch } = {}) {
  const payload = buildFeishuPayload(text, { secret });
  const res = await fetchImpl(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(`Feishu webhook failed (HTTP ${res.status}): ${bodyText}`);
  }
  let parsed = null;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    // Non-JSON 2xx response; treat as accepted.
  }
  const apiCode = parsed?.code ?? parsed?.StatusCode;
  if (typeof apiCode === 'number' && apiCode !== 0) {
    throw new Error(`Feishu webhook rejected message (code=${apiCode}): ${bodyText}`);
  }
  return bodyText;
}

function parseCliArgs(argv) {
  const opts = {
    externalPath: '',
    agentsPath: '',
    externalResult: 'success',
    agentsResult: 'success',
    eventName: process.env.GITHUB_EVENT_NAME || 'schedule',
    runUrl: '',
    dryRun: false,
    requireWebhook: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--require-webhook') opts.requireWebhook = true;
    else if (arg === '--external') opts.externalPath = argv[++i] ?? '';
    else if (arg === '--agents') opts.agentsPath = argv[++i] ?? '';
    else if (arg === '--external-result') opts.externalResult = argv[++i] ?? 'success';
    else if (arg === '--agents-result') opts.agentsResult = argv[++i] ?? 'success';
    else if (arg === '--event') opts.eventName = argv[++i] ?? '';
    else if (arg === '--run-url') opts.runUrl = argv[++i] ?? '';
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const external = readJsonOptional(opts.externalPath);
  const agents = readJsonOptional(opts.agentsPath);

  const digest = formatAuditDigest({
    externalReport: external.data,
    externalError: external.error,
    externalJobResult: opts.externalResult,
    agentsReport: agents.data,
    agentsError: agents.error,
    agentsJobResult: opts.agentsResult,
    eventName: opts.eventName,
    runUrl: opts.runUrl,
  });

  console.log(digest.text);

  if (opts.dryRun) return;

  const webhook = (
    process.env.FEISHU_UPSTREAM_AUDIT_WEBHOOK_URL
    || process.env.FEISHU_PATROL_WEBHOOK_URL
    || ''
  ).trim();
  const secret = (
    process.env.FEISHU_UPSTREAM_AUDIT_WEBHOOK_SECRET
    || process.env.FEISHU_PATROL_WEBHOOK_SECRET
    || ''
  ).trim();
  if (!webhook) {
    const message = '[feishu-notify] FEISHU_UPSTREAM_AUDIT_WEBHOOK_URL / FEISHU_PATROL_WEBHOOK_URL is not set; skipping Feishu notification.';
    if (opts.requireWebhook) {
      console.error(message);
      process.exit(1);
    }
    console.log(message);
    return;
  }

  const responseBody = await sendFeishuNotification(webhook, digest.text, { secret });
  console.log(`[feishu-notify] Sent successfully: ${responseBody}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err) => {
    console.error('[feishu-notify] Error:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
