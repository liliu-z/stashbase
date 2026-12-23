import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import worker, {
  CRON_DISPATCH_MAP,
  buildFeishuSignedPayload,
  dispatchWorkflow,
  handleScheduled,
} from './worker.mjs';
import { buildFeishuPayload } from '../notify-upstream-audit-feishu.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

function parseWranglerCrons(tomlText) {
  const match = tomlText.match(/\[triggers\][\s\S]*?crons\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(match, 'wrangler.toml must declare [triggers].crons');
  return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

test('wrangler.toml crons stay in sync with CRON_DISPATCH_MAP and target GitHub workflows', () => {
  const wranglerPath = path.join(__dirname, 'wrangler.toml');
  const wranglerText = fs.readFileSync(wranglerPath, 'utf8');
  assert.match(wranglerText, /^\s*workers_dev\s*=\s*false\s*$/m);

  const crons = parseWranglerCrons(wranglerText);
  assert.deepEqual(crons, Object.keys(CRON_DISPATCH_MAP));

  for (const [cron, targets] of Object.entries(CRON_DISPATCH_MAP)) {
    assert.ok(targets.length > 0, `cron "${cron}" must dispatch at least one workflow`);
    for (const target of targets) {
      const workflowPath = path.join(repoRoot, '.github', 'workflows', target.workflow);
      assert.ok(fs.existsSync(workflowPath), `missing workflow file ${target.workflow}`);
      const yaml = fs.readFileSync(workflowPath, 'utf8');
      assert.match(yaml, /^\s{2}workflow_dispatch:/m, `${target.workflow} must support workflow_dispatch`);
      assert.doesNotMatch(
        yaml,
        /^\s{2}schedule:/m,
        `${target.workflow} should not retain GitHub on.schedule once dispatched by Cloudflare Cron`,
      );
      if (target.inputs) {
        for (const key of Object.keys(target.inputs)) {
          assert.match(
            yaml,
            new RegExp(`^\\s{6}${key}:`, 'm'),
            `${target.workflow} must declare workflow_dispatch input "${key}"`,
          );
        }
      }
    }
  }
});

test('daily cron dispatches upstream-audit (with schedule trigger_source) and posthog-daily-patrol', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(null, { status: 204 });
  };

  const result = await handleScheduled(
    { cron: '37 23 * * *' },
    { GITHUB_TOKEN: 'ghp_test_token', GITHUB_REPO: 'liliu-z/stashbase', GITHUB_REF: 'main' },
    { fetchImpl, retryDelayMs: 0 },
  );

  assert.equal(result.failures.length, 0);
  assert.equal(result.dispatched.length, 2);
  assert.equal(calls.length, 2);

  assert.equal(
    calls[0].url,
    'https://api.github.com/repos/liliu-z/stashbase/actions/workflows/upstream-audit.yml/dispatches',
  );
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ghp_test_token');
  assert.equal(calls[0].init.headers['X-GitHub-Api-Version'], '2022-11-28');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    ref: 'main',
    inputs: { trigger_source: 'schedule' },
  });

  assert.equal(
    calls[1].url,
    'https://api.github.com/repos/liliu-z/stashbase/actions/workflows/posthog-daily-patrol.yml/dispatches',
  );
  assert.deepEqual(JSON.parse(calls[1].init.body), { ref: 'main' });
});

test('30-minute cron dispatches posthog-crash-spike-alert', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(null, { status: 204 });
  };

  const result = await handleScheduled(
    { cron: '12,42 * * * *' },
    { GITHUB_TOKEN: 'ghp_test_token' },
    { fetchImpl, retryDelayMs: 0 },
  );

  assert.equal(result.dispatched.length, 1);
  assert.equal(
    calls[0].url,
    'https://api.github.com/repos/liliu-z/stashbase/actions/workflows/posthog-crash-spike-alert.yml/dispatches',
  );
});

test('retries once on transient 5xx and fails fast on 401 without retrying', async () => {
  let transientAttempts = 0;
  const okAfterRetry = await dispatchWorkflow(
    { workflow: 'posthog-daily-patrol.yml', token: 'tok' },
    {
      fetchImpl: async () => {
        transientAttempts += 1;
        return transientAttempts === 1
          ? new Response('Bad Gateway', { status: 502 })
          : new Response(null, { status: 204 });
      },
      sleepImpl: async () => {},
    },
  );
  assert.equal(okAfterRetry.attempts, 2);
  assert.equal(transientAttempts, 2);

  let authAttempts = 0;
  await assert.rejects(
    dispatchWorkflow(
      { workflow: 'posthog-daily-patrol.yml', token: 'expired' },
      {
        fetchImpl: async () => {
          authAttempts += 1;
          return new Response('{"message":"Bad credentials"}', { status: 401 });
        },
        sleepImpl: async () => {},
      },
    ),
    /HTTP 401/,
  );
  assert.equal(authAttempts, 1);
});

test('dispatches remaining workflows on partial failure and sends Feishu failure alert', async () => {
  const dispatchedUrls = [];
  const feishuRequests = [];

  const fetchImpl = async (url, init) => {
    if (url.startsWith('https://open.feishu.cn/')) {
      feishuRequests.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }
    dispatchedUrls.push(url);
    if (url.includes('upstream-audit.yml')) {
      return new Response('{"message":"Bad credentials"}', { status: 401 });
    }
    return new Response(null, { status: 204 });
  };

  await assert.rejects(
    handleScheduled(
      { cron: '37 23 * * *' },
      {
        GITHUB_TOKEN: 'ghp_test',
        FEISHU_ALERT_WEBHOOK_URL: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
        FEISHU_ALERT_WEBHOOK_SECRET: 'feishu-secret',
      },
      { fetchImpl, sleepImpl: async () => {} },
    ),
    /Failed to dispatch 1\/2 workflow\(s\)/,
  );

  // Both workflows were attempted even though the first failed.
  assert.equal(dispatchedUrls.length, 2);
  assert.equal(feishuRequests.length, 1);
  assert.match(feishuRequests[0].body.content.text, /StashBase/);
  assert.match(feishuRequests[0].body.content.text, /upstream-audit\.yml/);
  assert.match(feishuRequests[0].body.content.text, /HTTP 401/);
  assert.ok(feishuRequests[0].body.sign);
});

test('Web Crypto Feishu HMAC signature matches Node crypto implementation', async () => {
  const webCryptoPayload = await buildFeishuSignedPayload('StashBase test', {
    secret: 'shared-secret',
    timestampSec: 1700000000,
  });
  const nodeCryptoPayload = buildFeishuPayload('StashBase test', {
    secret: 'shared-secret',
    timestampSec: 1700000000,
  });
  assert.deepEqual(webCryptoPayload, nodeCryptoPayload);
});

test('HTTP fetch handler rejects public requests with 404', async () => {
  const response = await worker.fetch(new Request('https://example.workers.dev/'));
  assert.equal(response.status, 404);
});
