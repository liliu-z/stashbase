# Cloudflare Cron Dispatcher for GitHub Actions

Punctual Cloudflare Worker that triggers StashBase's scheduled GitHub Actions workflows via the GitHub `workflow_dispatch` REST API, replacing GitHub Actions `on.schedule` (which frequently delays daily jobs by 2–6 hours and drops 30-minute jobs).

## Scheduled Workflows

| Cloudflare Cron (UTC) | CST | Dispatched GitHub Actions Workflow(s) |
| --- | --- | --- |
| `37 23 * * *` | `07:37` daily | `.github/workflows/upstream-audit.yml` (`trigger_source=schedule`), `.github/workflows/posthog-daily-patrol.yml` |
| `12,42 * * * *` | `:12` & `:42` every hour | `.github/workflows/posthog-crash-spike-alert.yml` |

`workers_dev = false` disables public HTTP access; the Worker runs only on Cloudflare Cron Triggers.

## One-Time Setup & Deploy

1. **Create a fine-grained GitHub PAT** at GitHub Settings → Developer settings → Personal access tokens → Fine-grained tokens:
   - **Repository access:** Only select repositories → `liliu-z/stashbase`
   - **Repository permissions:** `Actions: Read and write` (no other permissions needed)

2. **Authenticate Wrangler** (if your session expired):

   ```bash
   wrangler login
   ```

3. **Set Cloudflare Worker secrets** (run from `scripts/cloudflare-cron/`):

   ```bash
   cd scripts/cloudflare-cron
   wrangler secret put GITHUB_TOKEN
   # Optional: send a Feishu alert if dispatching fails (e.g. PAT expires)
   wrangler secret put FEISHU_ALERT_WEBHOOK_URL
   wrangler secret put FEISHU_ALERT_WEBHOOK_SECRET
   ```

4. **Deploy the Worker:**

   ```bash
   cd scripts/cloudflare-cron
   wrangler deploy
   ```

## Local Verification

Run the Worker locally and trigger a scheduled tick manually (requires a `.dev.vars` file with `GITHUB_TOKEN=...` in `scripts/cloudflare-cron/`, never committed):

```bash
cd scripts/cloudflare-cron
wrangler dev --test-scheduled
# In another terminal:
curl "http://localhost:8787/__scheduled?cron=37+23+*+*+*"
```

Unit and contract tests (verify `wrangler.toml` crons match `worker.mjs` and target workflow files):

```bash
pnpm test:release-gate
```
