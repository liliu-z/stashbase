/**
 * Starter scaffold builders shared by the onboarding workspace composer.
 */
import { escapeHtml, STARTER_CLAUDE_MD } from './project-starter.ts';

export { escapeHtml, STARTER_CLAUDE_MD };

export const STARTER_HOW_WE_TALK_SECTION = `## How we talk

Talk to me like a thoughtful collaborator, not like you're writing a formal report:

* Lead with the point. Keep replies concise and clear, no unnecessary warm-up.
* Keep it natural. Don't break a short answer into heavy headings or lists when plain prose works better.
* Be direct and honest. If you disagree or see a gap, say so without flattering me.
* Ask only when you truly need my answer to move forward—or during setup, where you ask one short question at a time.
* Reply in the language I write to you in.`;

export const STARTER_KEEPING_MY_FILES_SECTION = `## Keeping my files

You organize what I tell you and keep my files current; don't ask me to fill them in by hand. Save each answer in the same turn, even during setup, before asking the next question. Whenever you create or update files, end your reply with one short line per file and a clickable link, like \`Recorded: background → [profile.md](context/profile.md)\`.

Files hold only the content itself, never our back-and-forth discussion.

### Record what I tell you

* **About me & how I work** goes in [profile.md](context/profile.md) under the matching heading: background, style/preferences, and things to avoid.
* **Explicit standing instructions** go in [My standing instructions](#my-standing-instructions) below—lasting rules for tone, formatting, or how we work together. Preserve the general rules and existing instructions.
* **About my projects, topics, or facts** goes in \`context/work/\`. Keep one lowercase hyphenated file per topic or project (for example \`context/work/product-notes.md\`) and update it as things change instead of keeping an unsorted log.
* **Past examples and finished work** go in \`past-work/\`. Preserve the original wording; distill style habits into [profile.md](context/profile.md).

Record only what I tell you, what I add to this folder, or what a link I share shows. Don't invent missing details. If something conflicts with what's already recorded, ask before replacing it.`;

export const STARTER_STANDING_INSTRUCTIONS_HEADING = '## My standing instructions';

export const STARTER_STANDING_INSTRUCTIONS_COMMENT =
  '<!-- Add only explicit user instructions that apply going forward. Preserve the general rules above. Keep inferred style habits in context/profile.md. -->';

export function starterAgentsMd(projectName: string): string {
  return `# Agent Guide

This project (**${projectName}**) is my local workspace for recurring work. Keep my background, notes, and past work organized here so I don't have to re-explain things across chats.

${STARTER_HOW_WE_TALK_SECTION}

## How we work

When I give you a task, check if there is a matching workflow in \`workflows/\` and follow it.

| I say | Read first | You do |
| --- | --- | --- |
| Set me up | [workflows/setup.md](workflows/setup.md) | Ask about my work and preferences one question at a time, save each answer, and invite past examples |
| Tell you about myself, my work, or preferences | [Record what I tell you](#record-what-i-tell-you) | Save it to \`context/\` or my standing instructions right away and link what changed |
| Share past work or examples | \`past-work/\` | Save them intact and note writing or working habits in [profile.md](context/profile.md) |
| Ask to customize this guide or build a dashboard | [index.html](index.html) | Update or replace \`index.html\` to fit how I use this project |

Whatever we're doing, record lasting context I share as in [Record what I tell you](#record-what-i-tell-you).

${STARTER_KEEPING_MY_FILES_SECTION}

### Starter guide

\`index.html\` is a plain local guide to this workspace. Leave it as-is unless I ask to update it or turn it into a custom project dashboard.

${STARTER_STANDING_INSTRUCTIONS_HEADING}

${STARTER_STANDING_INSTRUCTIONS_COMMENT}
`;
}

export const STARTER_PROFILE_MD = `# Profile

Who I am and how I like to work. Say **"Set me up"** in Chat to fill this in together, or edit it anytime.

## Background

## Working & writing style

## Avoid
`;

export const STARTER_SETUP_MD = `# Set Me Up

Help me tailor this workspace to my recurring work. Ask one short question at a time, and skip anything my message or saved files already answer.

## Start the conversation

1. **What are you using this project for?** A sentence or two about your recurring work or goal is enough.
2. **How do you like to work and communicate?** For example: tone, language, level of detail, or anything to avoid. If I'm unsure, use the general rules in [AGENTS.md](../AGENTS.md) and learn from my work later.

## Save each answer before asking the next question

After **each** answer, save everything it gives you in the same turn; don't wait for the remaining questions.

* Update [profile.md](../context/profile.md) with my background, style, and anything to avoid under the matching headings.
* Put explicit instructions that should apply going forward in the **My standing instructions** section of [AGENTS.md](../AGENTS.md#my-standing-instructions). Preserve the general rules and existing instructions.
* Record concrete project or topic facts in \`context/work/\`, one file per topic or project.
* If an answer conflicts with existing notes, save the non-conflicting parts and ask before replacing the conflict.
* Ask the next question in your reply, then end with one short line and a clickable link for every changed file.

## Then invite past work

After saving those answers, ask: **Do you have 2–3 examples of past work, notes, or references you'd like me to learn from? You can paste them here or drop files into \`past-work/\`—or skip this for now.**

If I share examples, save each one in \`past-work/\` preserving its original text, note useful style or structural habits in [profile.md](../context/profile.md), and link the saved files.

## Shape the workspace together

Once I've shared examples or skipped, say setup is ready and ask what I'd like to work on first.

When I describe a recurring task (such as weekly updates, research notes, client proposals, or content drafts), offer to add a focused workflow file under \`workflows/\` and list it in [AGENTS.md](../AGENTS.md#how-we-work).
`;

export const STARTER_INDEX_STYLE = `  :root {
    color-scheme: light;
    --bg: #ffffff;
    --surface: #fbfbfa;
    --card: #ffffff;
    --text: #201f1d;
    --muted: #66635e;
    --faint: #8c8882;
    --line: rgba(32, 31, 29, 0.1);
    --line-strong: rgba(32, 31, 29, 0.18);
    --hover: rgba(32, 31, 29, 0.045);
    --chip-bg: #f3f2ef;
    --banner: linear-gradient(135deg, #f3f1ec 0%, #eaeff6 52%, #eef4ec 100%);
    --accent-pill-bg: #eef2f7;
    --accent-pill-fg: #2b4560;
    --green-pill-bg: #ecf4ea;
    --green-pill-fg: #2c5126;
    --amber-pill-bg: #f8f1df;
    --amber-pill-fg: #6b4e16;
    --lavender-pill-bg: #f0ecf8;
    --lavender-pill-fg: #4a376c;
    --shadow: 0 1px 2px rgba(15, 15, 15, 0.04), 0 0 0 1px var(--line);
    --sans: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      color-scheme: dark;
      --bg: #171717;
      --surface: #1d1d1c;
      --card: #1e1e1d;
      --text: rgba(255, 255, 255, 0.88);
      --muted: rgba(255, 255, 255, 0.58);
      --faint: rgba(255, 255, 255, 0.38);
      --line: rgba(255, 255, 255, 0.1);
      --line-strong: rgba(255, 255, 255, 0.2);
      --hover: rgba(255, 255, 255, 0.06);
      --chip-bg: rgba(255, 255, 255, 0.07);
      --banner: linear-gradient(135deg, #21201d 0%, #1c232d 52%, #1d261e 100%);
      --accent-pill-bg: rgba(114, 165, 219, 0.16);
      --accent-pill-fg: #a8ccf2;
      --green-pill-bg: rgba(132, 196, 120, 0.16);
      --green-pill-fg: #b1e0a9;
      --amber-pill-bg: rgba(226, 187, 94, 0.16);
      --amber-pill-fg: #ecd08b;
      --lavender-pill-bg: rgba(173, 146, 224, 0.16);
      --lavender-pill-fg: #cfb8f6;
      --shadow: 0 1px 2px rgba(0, 0, 0, 0.24), 0 0 0 1px var(--line);
    }
  }
  * { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: var(--sans);
    font-size: 15px;
    line-height: 1.6;
    -webkit-font-smoothing: antialiased;
  }
  a { color: inherit; text-decoration: none; }
  button {
    font: inherit;
    color: inherit;
    background: none;
    border: 0;
    padding: 0;
    cursor: pointer;
  }
  code {
    font-family: var(--mono);
    font-size: 0.88em;
    padding: 1px 5px;
    border-radius: 5px;
    background: var(--chip-bg);
  }
  .banner {
    height: 112px;
    background: var(--banner);
    border-bottom: 1px solid var(--line);
  }
  .page {
    max-width: 820px;
    margin: 0 auto;
    padding: 0 36px 72px;
  }
  .hero {
    margin-top: -34px;
    margin-bottom: 32px;
  }
  .badge-row {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    border-radius: 999px;
    background: var(--card);
    box-shadow: var(--shadow);
    font-size: 12px;
    font-weight: 500;
    color: var(--muted);
    letter-spacing: 0.01em;
  }
  .badge-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: #5b9a68;
  }
  h1 {
    margin: 18px 0 8px;
    font-size: 32px;
    font-weight: 650;
    line-height: 1.2;
    letter-spacing: -0.02em;
  }
  .lead {
    margin: 0;
    max-width: 640px;
    color: var(--muted);
    font-size: 16px;
  }
  .callout {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    padding: 18px 20px;
    margin-bottom: 32px;
    border-radius: 14px;
    background: var(--surface);
    box-shadow: var(--shadow);
  }
  .callout-copy {
    min-width: 240px;
    flex: 1;
  }
  .callout-title {
    margin: 0 0 2px;
    font-size: 15px;
    font-weight: 600;
  }
  .callout-detail {
    margin: 0;
    font-size: 14px;
    color: var(--muted);
  }
  .prompt-chip {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    height: 34px;
    padding: 0 12px;
    border-radius: 9px;
    background: var(--card);
    box-shadow: var(--shadow);
    font-size: 14px;
    font-weight: 500;
    transition: background-color 140ms ease;
  }
  .prompt-chip:hover { background: var(--hover); }
  .prompt-chip .hint {
    font-size: 12px;
    font-weight: 400;
    color: var(--faint);
  }
  .section {
    margin-bottom: 32px;
  }
  .section-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 14px;
  }
  h2 {
    margin: 0;
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--muted);
  }
  .steps {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
  }
  .step-card {
    padding: 16px;
    border-radius: 12px;
    background: var(--card);
    box-shadow: var(--shadow);
  }
  .step-num {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    margin-bottom: 10px;
    border-radius: 999px;
    background: var(--chip-bg);
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
  }
  .step-card h3 {
    margin: 0 0 6px;
    font-size: 14px;
    font-weight: 600;
  }
  .step-card p {
    margin: 0;
    font-size: 13.5px;
    color: var(--muted);
  }
  .files-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }
  .file-card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 15px 16px;
    border-radius: 12px;
    background: var(--card);
    box-shadow: var(--shadow);
    transition: background-color 140ms ease, box-shadow 140ms ease;
  }
  a.file-card:hover {
    background: var(--hover);
    box-shadow: 0 2px 6px rgba(15, 15, 15, 0.06), 0 0 0 1px var(--line-strong);
  }
  .file-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .file-path {
    font-family: var(--mono);
    font-size: 13px;
    font-weight: 600;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 500;
    white-space: nowrap;
  }
  .pill-blue { background: var(--accent-pill-bg); color: var(--accent-pill-fg); }
  .pill-green { background: var(--green-pill-bg); color: var(--green-pill-fg); }
  .pill-amber { background: var(--amber-pill-bg); color: var(--amber-pill-fg); }
  .pill-lavender { background: var(--lavender-pill-bg); color: var(--lavender-pill-fg); }
  .file-desc {
    margin: 0;
    font-size: 13.5px;
    color: var(--muted);
  }
  .foot {
    padding-top: 18px;
    border-top: 1px solid var(--line);
    font-size: 13px;
    color: var(--faint);
  }
  @media (max-width: 720px) {
    .page { padding: 0 20px 56px; }
    .steps, .files-grid { grid-template-columns: minmax(0, 1fr); }
    h1 { font-size: 26px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .prompt-chip, .file-card { transition: none; }
  }`;

export const STARTER_COPY_PROMPT_SCRIPT = `<script>
    (function () {
      var btn = document.getElementById('copy-prompt');
      var status = document.getElementById('copy-status');
      if (!btn || !status) return;
      var resetTimer = null;
      btn.addEventListener('click', function () {
        var text = 'Set me up';
        var done = function () {
          status.textContent = 'Copied';
          if (resetTimer) clearTimeout(resetTimer);
          resetTimer = setTimeout(function () { status.textContent = 'Copy'; }, 1600);
        };
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(text).then(done, function () {
            status.textContent = 'Say in Chat';
          });
        } else {
          status.textContent = 'Say in Chat';
        }
      });
    })();
  </script>`;

export function starterIndexHtml(projectName: string): string {
  const safeName = escapeHtml(projectName);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeName} — Project Guide</title>
<style>
${STARTER_INDEX_STYLE}
</style>
</head>
<body>
  <div class="banner" aria-hidden="true"></div>
  <main class="page">
    <header class="hero">
      <div class="badge-row">
        <span class="badge-dot" aria-hidden="true"></span>
        <span>StashBase Project Guide</span>
      </div>
      <h1>${safeName}</h1>
      <p class="lead">Your local project is ready. Keep your context, references, and past work here so your agent already knows how you work.</p>
    </header>

    <section class="callout" aria-label="Quick start">
      <div class="callout-copy">
        <p class="callout-title">Start by saying “Set me up” in Chat</p>
        <p class="callout-detail">Your agent will ask a few quick questions one at a time and save each answer straight into this folder.</p>
      </div>
      <button type="button" class="prompt-chip" id="copy-prompt" aria-label="Copy Set me up prompt">
        <span>“Set me up”</span>
        <span class="hint" id="copy-status">Copy</span>
      </button>
    </section>

    <section class="section" aria-label="How this workspace grows">
      <div class="section-head">
        <h2>How it works</h2>
      </div>
      <div class="steps">
        <article class="step-card">
          <span class="step-num">1</span>
          <h3>Shape it in Chat</h3>
          <p>Tell your agent what you're working on and how you like to communicate. It updates your profile and standing rules for you.</p>
        </article>
        <article class="step-card">
          <span class="step-num">2</span>
          <h3>Add real material</h3>
          <p>Drop past examples into <code>past-work/</code> or reference files into <code>context/</code>—Markdown, PDFs, Word docs, or spreadsheets.</p>
        </article>
        <article class="step-card">
          <span class="step-num">3</span>
          <h3>Make it yours</h3>
          <p>Ask your agent to add repeatable steps in <code>workflows/</code> or turn this <code>index.html</code> into a live dashboard for your project.</p>
        </article>
      </div>
    </section>

    <section class="section" aria-label="Starter files">
      <div class="section-head">
        <h2>What's in this folder</h2>
      </div>
      <div class="files-grid">
        <a class="file-card" href="AGENTS.md">
          <div class="file-top">
            <span class="file-path">AGENTS.md</span>
            <span class="pill pill-blue">Guide</span>
          </div>
          <p class="file-desc">Working rules, how your agent keeps files organized, and your standing instructions. <code>CLAUDE.md</code> points here too.</p>
        </a>
        <a class="file-card" href="workflows/setup.md">
          <div class="file-top">
            <span class="file-path">workflows/setup.md</span>
            <span class="pill pill-lavender">Workflow</span>
          </div>
          <p class="file-desc">The step-by-step setup flow your agent follows when you say “Set me up.”</p>
        </a>
        <a class="file-card" href="context/profile.md">
          <div class="file-top">
            <span class="file-path">context/profile.md</span>
            <span class="pill pill-green">Context</span>
          </div>
          <p class="file-desc">Your background, working and writing style, and what to avoid. Updated automatically as you share preferences.</p>
        </a>
        <div class="file-card">
          <div class="file-top">
            <span class="file-path">context/work/ &amp; past-work/</span>
            <span class="pill pill-amber">Folders</span>
          </div>
          <p class="file-desc">Organized notes on ongoing topics in <code>context/work/</code>, and real examples or finished work in <code>past-work/</code>.</p>
        </div>
      </div>
    </section>

    <footer class="foot">
      This page is an ordinary local HTML file (<code>index.html</code>) rendered natively by StashBase—edit it directly or ask your agent to replace it anytime.
    </footer>
  </main>

  ${STARTER_COPY_PROMPT_SCRIPT}
</body>
</html>
`;
}
