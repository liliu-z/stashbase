/**
 * Cloudflare Worker Cron dispatcher for StashBase GitHub Actions workflows.
 *
 * Replaces GitHub Actions `on.schedule` (which frequently delays daily jobs by
 * 2-6 hours and drops 30-minute crons) with punctual Cloudflare Cron Triggers
 * that call GitHub's `workflow_dispatch` REST API.
 *
 * Required Wrangler secret:
 *   GITHUB_TOKEN                 Fine-grained PAT with `Actions: Read and write`
 *                                scoped only to `liliu-z/stashbase`
 *
 * Optional Wrangler secrets:
 *   FEISHU_ALERT_WEBHOOK_URL     Feishu custom bot webhook for dispatch failure alerts
 *   FEISHU_ALERT_WEBHOOK_SECRET  Optional Feishu custom bot signing secret
 *
 * Wrangler vars (configured in wrangler.toml):
 *   GITHUB_REPO                  Defaults to `liliu-z/stashbase`
 *   GITHUB_REF                   Defaults to `main`
 */

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const USER_AGENT = 'stashbase-github-cron-worker';
const DEFAULT_REPO = 'liliu-z/stashbase';
const DEFAULT_REF = 'main';
const DEFAULT_RETRY_DELAY_MS = 1500;
const MAX_ERROR_BODY_LEN = 300;

/**
 * Maps each cron expression in `wrangler.toml` `[triggers].crons` to the
 * GitHub Actions workflow(s) it dispatches.
 */
export const CRON_DISPATCH_MAP = Object.freeze({
  // Daily at 23:37 UTC (07:37 CST): upstream CLI/surface audit + daily PostHog patrol.
  '37 23 * * *': Object.freeze([
    Object.freeze({
      workflow: 'upstream-audit.yml',
      inputs: Object.freeze({ trigger_source: 'schedule' }),
    }),
    Object.freeze({
      workflow: 'posthog-daily-patrol.yml',
    }),
  ]),
  // Every 30 minutes at :12 and :42: multi-device crash spike escalation check.
  '12,42 * * * *': Object.freeze([
    Object.freeze({
      workflow: 'posthog-crash-spike-alert.yml',
    }),
  ]),
});

function truncate(text, limit = MAX_ERROR_BODY_LEN) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit - 1)}…`;
}

function isRetryableStatus(status) {
  return status === 429 || status >= 500;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function dispatchWorkflow(
  { repo = DEFAULT_REPO, ref = DEFAULT_REF, workflow, inputs, token },
  {
    fetchImpl = fetch,
    sleepImpl = defaultSleep,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    maxAttempts = 2,
  } = {},
) {
  if (!token) {
    throw new Error('Missing GITHUB_TOKEN secret');
  }
  const url = `${GITHUB_API_BASE}/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
  const body = inputs && Object.keys(inputs).length > 0 ? { ref, inputs } : { ref };
  const init = {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
    },
    body: JSON.stringify(body),
  };

  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, init);
      if (response.ok) {
        return { workflow, status: response.status, attempts: attempt };
      }
      const responseText = truncate(await response.text().catch(() => ''));
      const err = new Error(
        `GitHub workflow_dispatch failed for ${workflow} (HTTP ${response.status})${responseText ? `: ${responseText}` : ''}`,
      );
      err.status = response.status;
      if (attempt < maxAttempts && isRetryableStatus(response.status)) {
        lastError = err;
        await sleepImpl(retryDelayMs);
        continue;
      }
      throw err;
    } catch (error) {
      if (error && typeof error.status === 'number') {
        throw error;
      }
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt < maxAttempts) {
        await sleepImpl(retryDelayMs);
        continue;
      }
      throw new Error(
        `GitHub workflow_dispatch network error for ${workflow}: ${lastError.message}`,
      );
    }
  }
  throw lastError ?? new Error(`GitHub workflow_dispatch failed for ${workflow}`);
}

export async function buildFeishuSignedPayload(
  text,
  { secret = '', timestampSec = Math.floor(Date.now() / 1000) } = {},
) {
  const payload = {
    msg_type: 'text',
    content: { text },
  };
  if (secret) {
    const ts = String(timestampSec);
    const keyBytes = new TextEncoder().encode(`${ts}\n${secret}`);
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      keyBytes,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const sigBuffer = await crypto.subtle.sign('HMAC', cryptoKey, new Uint8Array(0));
    const sigBytes = new Uint8Array(sigBuffer);
    let binary = '';
    for (let i = 0; i < sigBytes.length; i += 1) {
      binary += String.fromCharCode(sigBytes[i]);
    }
    payload.timestamp = ts;
    payload.sign = btoa(binary);
  }
  return payload;
}

export async function sendDispatchFailureAlert(
  { cron, repo, failures },
  env,
  { fetchImpl = fetch, now = new Date() } = {},
) {
  const webhookUrl = String(env?.FEISHU_ALERT_WEBHOOK_URL || '').trim();
  if (!webhookUrl) return false;

  const secret = String(env?.FEISHU_ALERT_WEBHOOK_SECRET || '').trim();
  const timeLabel = now.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  const lines = [
    `🔴 [调度异常] StashBase Cloudflare Cron 触发 GitHub Actions 失败（${timeLabel}）`,
    `仓库：${repo}`,
    `Cron：${cron}`,
    '',
    '失败明细：',
    ...failures.map((item) => `• ${item.workflow}: ${item.error}`),
    '',
    '排查建议：优先检查 Cloudflare Secret `GITHUB_TOKEN` 是否过期，或目标 workflow 文件名 / inputs 是否变更。',
  ];

  const payload = await buildFeishuSignedPayload(lines.join('\n'), { secret });
  const response = await fetchImpl(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const bodyText = truncate(await response.text().catch(() => ''));
    console.error(`[cf-cron] Failed to send Feishu alert (HTTP ${response.status}): ${bodyText}`);
    return false;
  }
  return true;
}

export async function handleScheduled(controller, env, options = {}) {
  const cron = String(controller?.cron || '').trim();
  const targets = CRON_DISPATCH_MAP[cron];
  if (!targets || targets.length === 0) {
    console.warn(`[cf-cron] No workflows configured for cron "${cron}"`);
    return { cron, dispatched: [], failures: [] };
  }

  const repo = String(env?.GITHUB_REPO || DEFAULT_REPO).trim();
  const ref = String(env?.GITHUB_REF || DEFAULT_REF).trim();
  const token = String(env?.GITHUB_TOKEN || '').trim();

  const settled = await Promise.allSettled(
    targets.map((target) =>
      dispatchWorkflow(
        {
          repo,
          ref,
          workflow: target.workflow,
          inputs: target.inputs,
          token,
        },
        options,
      ),
    ),
  );

  const dispatched = [];
  const failures = [];
  settled.forEach((result, index) => {
    const workflow = targets[index].workflow;
    if (result.status === 'fulfilled') {
      dispatched.push(result.value);
      console.log(
        `[cf-cron] Dispatched ${workflow} on ${repo}@${ref} (cron="${cron}", HTTP ${result.value.status})`,
      );
    } else {
      const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
      failures.push({ workflow, error: message });
      console.error(`[cf-cron] Failed to dispatch ${workflow} (cron="${cron}"): ${message}`);
    }
  });

  if (failures.length > 0) {
    await sendDispatchFailureAlert({ cron, repo, failures }, env, options);
    throw new Error(
      `Failed to dispatch ${failures.length}/${targets.length} workflow(s) for cron "${cron}": ${failures
        .map((f) => `${f.workflow} (${f.error})`)
        .join('; ')}`,
    );
  }

  return { cron, dispatched, failures };
}

export default {
  async scheduled(controller, env) {
    await handleScheduled(controller, env);
  },

  fetch() {
    return new Response('Not Found', { status: 404 });
  },
};
