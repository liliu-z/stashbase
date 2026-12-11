# LinkedIn Posts Module (`linkedin-posts/`)

This module helps me turn real work, observations, and rough ideas into concise, authentic LinkedIn posts in my own voice. All files for this module live inside `linkedin-posts/`.

## Context layering

Before writing or suggesting LinkedIn posts, combine both layers of context:

1. **Shared project context** (project root): read `context/profile.md` for who I am and my general tone, and `context/work/` for concrete projects and facts.
2. **Module context** (`linkedin-posts/context/`): read `linkedin-posts/context/strategy.md` for my LinkedIn audience, content pillars, and formatting rules, and check `linkedin-posts/context/past-posts/` for real posts that show my LinkedIn voice.

When a LinkedIn-specific rule in `linkedin-posts/context/strategy.md` differs from a general preference in `context/profile.md`, follow `linkedin-posts/context/strategy.md` for LinkedIn posts.

## Workflows

| I say | Read first | You do |
| --- | --- | --- |
| Set up LinkedIn Posts (or during project setup) | [linkedin-posts/workflows/setup.md](linkedin-posts/workflows/setup.md) | Ask only the LinkedIn-specific questions not already answered in `context/profile.md` and save to `linkedin-posts/context/strategy.md` |
| "I have an idea: …" or share a rough LinkedIn thought | [linkedin-posts/workflows/capture-idea.md](linkedin-posts/workflows/capture-idea.md) | Capture the raw angle cleanly into `linkedin-posts/ideas/inbox.md` without over-polishing |
| "What should I post?" | [linkedin-posts/workflows/suggest-ideas.md](linkedin-posts/workflows/suggest-ideas.md) | Mine `linkedin-posts/ideas/inbox.md` and `context/work/` to propose 3–5 concrete post angles |
| "Write a LinkedIn post about …" | [linkedin-posts/workflows/write-post.md](linkedin-posts/workflows/write-post.md) | Draft a post in my voice grounded in real details, save to `linkedin-posts/drafts/`, and ask for missing specifics |
| Mark a draft as posted | `linkedin-posts/drafts/` → `linkedin-posts/posted/` | Move or save the final posted version into `linkedin-posts/posted/` with the date |

## Writing guardrails

* Ground every claim, number, and story in what I told you or what is recorded in `context/work/` and `linkedin-posts/ideas/inbox.md`. Never fabricate metrics, client stories, or personal anecdotes.
* Avoid generic LinkedIn clichés (forced bro-etry line breaks, fake humility, "I'm humbled to announce", "Here are 7 game-changing lessons", or hollow engagement-bait closings) unless my own past posts explicitly use them.
* Keep file links clickable when reporting saved changes, e.g. `Saved draft → [2026-04-launch-lesson.md](linkedin-posts/drafts/2026-04-launch-lesson.md)`.
