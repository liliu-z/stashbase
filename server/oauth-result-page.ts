const APP_RETURN_URL = 'stashbase://oauth-complete';

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char] ?? char);
}

export function oauthResultPage({
  title,
  message,
  kind = 'success',
  autoReturn = false,
  returnStatusUrl,
  returnIntentUrl,
  appReturnSupported = process.env.STASHBASE_PACKAGED === '1',
}: {
  title: string;
  message: string;
  kind?: 'success' | 'error';
  autoReturn?: boolean;
  returnStatusUrl?: string;
  returnIntentUrl?: string;
  appReturnSupported?: boolean;
}): string {
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const returnStatusJson = JSON.stringify(returnStatusUrl ?? '').replace(/</g, '\\u003c');
  const returnIntentJson = JSON.stringify(returnIntentUrl ?? '').replace(/</g, '\\u003c');
  const isSuccess = kind === 'success';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <title>${safeTitle}</title>
  <style>
    /* Match the API handoff without fetching assets from the loopback page. */
    :root { color-scheme: light; --ink: #191919; --paper: #fcfcfc; --surface: #fff; --line: #e2e2e2; --subtle: #f4f4f4; --muted: #636363; --secondary: #767676; --divider: #efefef; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: var(--ink); background: var(--paper); }
    @media (prefers-color-scheme: dark) { :root { color-scheme: dark; --ink: #f5f5f5; --paper: #171717; --surface: #252525; --line: #444; --subtle: #333; --muted: #bfbfbf; --secondary: #aaa; --divider: #393939; } }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100svh; display: flex; flex-direction: column; }
    .brand { display: inline-flex; align-items: center; gap: 10px; font-size: 20px; font-weight: 650; letter-spacing: -.6px; color: inherit; text-decoration: none; }
    .brand svg { width: 30px; height: 30px; }
    header { padding: 32px 40px; }
    main { flex: 1; grid-template-columns: minmax(0, 1fr); display: grid; place-items: center; padding: 32px 24px 64px; }
    .card { overflow-wrap: anywhere; width: 100%; max-width: 440px; padding: 40px; border: 1px solid var(--line); border-radius: 20px; background: var(--surface); box-shadow: 0 8px 40px #19191905; }
    .steps { display: flex; align-items: center; gap: 10px; margin: 0 0 40px; padding: 0; list-style: none; color: var(--secondary); font-size: 12px; }
    .steps li { display: flex; align-items: center; gap: 7px; line-height: 1.4; }
    .steps li + li::before { content: ""; width: 24px; height: 1px; background: var(--line); margin-right: 3px; }
    .steps [aria-current] { color: var(--ink); }
    .step-number { flex: none; display: grid; place-items: center; width: 20px; height: 20px; border-radius: 50%; background: var(--subtle); font-size: 11px; }
    [aria-current] .step-number { background: var(--ink); color: var(--surface); }
    .symbol { display: grid; place-items: center; width: 56px; height: 56px; border: 1px solid var(--line); border-radius: 16px; margin-bottom: 24px; background: var(--paper); }
    .symbol svg { width: 25px; height: 25px; }
    h1, .description, .hint { text-wrap: balance; }
    h1 { margin: 0 0 12px; font-size: 30px; line-height: 1.2; letter-spacing: -1px; font-weight: 600; }
    .description { min-height: 2lh; margin: 0; color: var(--muted); font-size: 15px; line-height: 1.65; }
    .status { display: flex; align-items: center; gap: 10px; margin-top: 28px; font-size: 13px; line-height: 1.5; }
    .spinner { flex: 0 0 auto; width: 14px; height: 14px; border: 1.5px solid var(--line); border-top-color: var(--ink); border-radius: 50%; animation: spin .9s linear infinite; }
    .hint { box-sizing: content-box; min-height: 2lh; margin: 28px 0 0; padding-top: 22px; border-top: 1px solid var(--divider); color: var(--muted); font-size: 12px; line-height: 1.7; }
    .action { display: block; text-align: center; text-decoration: none; width: 100%; margin-top: 24px; border: 1px solid var(--ink); border-radius: 9px; padding: 12px 18px; background: var(--ink); color: var(--surface); font: inherit; font-size: 14px; font-weight: 500; cursor: pointer; }
    .action:hover { opacity: .85; }
    .action:focus-visible { outline: 3px solid #999; outline-offset: 3px; }
    [hidden] { display: none !important; }
    footer { padding: 0 24px 28px; text-align: center; color: var(--secondary); font-size: 12px; }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
    @media (max-width: 480px) { header { padding: 24px; } main { padding: 20px 16px 40px; } .card { padding: 28px; } h1 { font-size: clamp(24px, 7.5vw, 28px); } }
  </style>
</head>
<body>
<header><div class="brand">
<svg viewBox="58 36 412 412" fill="none" aria-hidden="true"><g stroke="#999" stroke-width="24" stroke-linecap="round" stroke-linejoin="round"><path d="M104 210 L104 321.1 A24 24 0 0 0 116.1 342 L216.9 399.7"/></g><g stroke="currentColor" stroke-width="32" stroke-linecap="round" stroke-linejoin="round"><path d="M338 111 L267.9 70.84 A24 24 0 0 0 244.1 70.84 L128.3 137.2 A24 24 0 0 0 128.3 178.8 L244.1 245.2 A24 24 0 0 0 267.9 245.2 L384.1 178.6 A24 24 0 0 1 420 199.4 L420 328.1 A24 24 0 0 1 407.9 348.9 L291.9 415.4 A24 24 0 0 1 256 394.6 L256 344"/></g></svg>
StashBase</div></header>
<main class="shell">
<section class="card" data-auto-return="${autoReturn && appReturnSupported ? 'true' : 'false'}" aria-labelledby="result-title">
<ol class="steps" aria-label="Sign-in progress"><li><span class="step-number">1</span> Sign in</li><li aria-current="step"><span class="step-number">2</span> Return to app</li></ol>
<div class="symbol" aria-hidden="true"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M21.8 12.2c0-.7-.1-1.5-.2-2.2H12v4.2h5.5a4.7 4.7 0 0 1-2 3.1v2.6h3.3c1.9-1.8 3-4.4 3-7.7ZM12 22c2.7 0 5-.9 6.7-2.5l-3.3-2.6c-.9.6-2.1 1-3.4 1-2.6 0-4.8-1.8-5.6-4.2H3v2.7A10 10 0 0 0 12 22ZM6.4 13.7a6 6 0 0 1 0-3.4V7.6H3a10 10 0 0 0 0 8.8l3.4-2.7ZM12 6.1c1.4 0 2.7.5 3.7 1.5l2.8-2.8A9.6 9.6 0 0 0 12 2a10 10 0 0 0-9 5.6l3.4 2.7C7.2 7.9 9.4 6.1 12 6.1Z"/></svg></div>
<h1 id="result-title">${safeTitle}</h1>
<p class="description">${safeMessage}</p>
${appReturnSupported ? `
<div class="status" role="status" aria-live="polite"${autoReturn ? '' : ' hidden'}>
  <span class="spinner" aria-hidden="true"${autoReturn ? '' : ' hidden'}></span>
  <span id="return-status">${autoReturn ? 'Returning to StashBase…' : ''}</span>
</div>
<a class="action" id="return-button" href="${APP_RETURN_URL}"${autoReturn ? ' hidden' : ''}>Open StashBase</a>
<noscript><style>.status { display: none; }</style><p>Return to your running StashBase window.</p></noscript>
` : '<p class="status">Return to your running StashBase window.</p>'}
<p class="hint">${isSuccess ? 'Once StashBase opens, you can close this tab and continue working in the app.' : 'Keep StashBase open while you sign in. You can close this tab and start again from the app.'}</p>
</section>
</main>
<footer>A little space for your next big idea.</footer>
  ${appReturnSupported ? `<script>
    (() => {
      const card = document.querySelector('.card');
      const button = document.getElementById('return-button');
      const status = document.getElementById('return-status');
      const spinner = card.querySelector('.spinner');
      const progress = card.querySelector('.status');
      const autoReturn = card.dataset.autoReturn === 'true';
      const returnStatusUrl = ${returnStatusJson};
      const returnIntentUrl = ${returnIntentJson};
      let handedOff = false;
      let returnAttempted = false;

      const closeAfterAcknowledgement = () => {
        if (handedOff) return;
        handedOff = true;
        progress.hidden = false;
        spinner.hidden = true;
        button.hidden = true;
        status.textContent = 'StashBase is open. You can close this page.';
        window.setTimeout(() => window.close(), 250);
      };

      const pollAcknowledgement = async () => {
        if (handedOff || !returnAttempted || !returnStatusUrl) return;
        try {
          const response = await fetch(returnStatusUrl, { cache: 'no-store' });
          const result = response.ok ? await response.json() : null;
          if (result && result.appReturned === true) {
            closeAfterAcknowledgement();
            return;
          }
        } catch { /* keep the fallback visible and retry */ }
        window.setTimeout(pollAcknowledgement, 300);
      };

      // One line at a time says where the return stands. Only a press of the
      // button earns "once more"; a missed automatic attempt says so and
      // offers the button.
      const beginReturnAttempt = (pressed) => {
        if (!returnAttempted) {
          returnAttempted = true;
          void pollAcknowledgement();
        }
        progress.hidden = false;
        spinner.hidden = false;
        status.textContent = 'Opening StashBase…';
        window.setTimeout(() => {
          if (handedOff) return;
          spinner.hidden = true;
          button.hidden = false;
          status.textContent = pressed
            ? 'Still not open. Try once more.'
            : 'StashBase didn’t open on its own.';
        }, 1600);
      };

      const openStashBase = async (pressed) => {
        beginReturnAttempt(pressed);
        if (returnIntentUrl) {
          try { await fetch(returnIntentUrl, { method: 'POST', cache: 'no-store' }); }
          catch { /* the native fallback can still open the app */ }
        }
        window.location.href = '${APP_RETURN_URL}';
      };

      button.addEventListener('click', (event) => {
        event.preventDefault();
        void openStashBase(true);
      });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') void pollAcknowledgement();
      });

      if (!autoReturn) return;
      window.setTimeout(() => {
        if (!handedOff && document.visibilityState === 'visible' && document.hasFocus()) {
          void openStashBase(false);
        }
      }, 1200);
      // A page that never tried (out of focus) still offers the button.
      window.setTimeout(() => {
        if (handedOff || returnAttempted) return;
        spinner.hidden = true;
        button.hidden = false;
        status.textContent = 'StashBase didn’t open on its own.';
      }, 2800);
    })();
  </script>` : ''}
</body>
</html>`;
}
