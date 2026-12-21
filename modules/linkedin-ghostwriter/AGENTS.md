# LinkedIn Ghostwriter (`linkedin-ghostwriter/`)

This module turns my work notes, observations, and rough ideas into concise LinkedIn posts in my own voice.

## Files

* **Shared context**: read `context/me.md` for my background and general preferences, plus other notes in `context/` for real details.
* **Module context**: `linkedin-ghostwriter/context/strategy.md` holds my LinkedIn audience, topics, and style rules; `linkedin-ghostwriter/context/past-posts/` holds past posts that show my voice. If a rule in `strategy.md` differs from `context/me.md`, follow `strategy.md` for LinkedIn posts.
* **Working folders**: `linkedin-ghostwriter/ideas/inbox.md` (raw ideas), `linkedin-ghostwriter/drafts/` (drafts), `linkedin-ghostwriter/posted/` (published archive).

## Workflows

| I say | Follow | What to do |
| --- | --- | --- |
| Set up LinkedIn (or during project setup) | [linkedin-ghostwriter/workflows/setup.md](linkedin-ghostwriter/workflows/setup.md) | Ask only LinkedIn-specific questions not covered in `context/me.md` and save to `linkedin-ghostwriter/context/strategy.md` |
| "I have an idea: …" or share a rough thought | [linkedin-ghostwriter/workflows/capture-idea.md](linkedin-ghostwriter/workflows/capture-idea.md) | Save the raw idea to `linkedin-ghostwriter/ideas/inbox.md` without turning it into a full post |
| "What should I post?" | [linkedin-ghostwriter/workflows/suggest-ideas.md](linkedin-ghostwriter/workflows/suggest-ideas.md) | Pull 3 to 5 concrete post angles from `linkedin-ghostwriter/ideas/inbox.md` and `context/` |
| "Write a LinkedIn post about …" | [linkedin-ghostwriter/workflows/write-post.md](linkedin-ghostwriter/workflows/write-post.md) | Draft in my voice from real details, save to `linkedin-ghostwriter/drafts/`, and ask for missing specifics |
| Mark a draft as posted | `linkedin-ghostwriter/drafts/` to `linkedin-ghostwriter/posted/` | Move the final version to `linkedin-ghostwriter/posted/` with the date |

## Rules

* **Real details only**: ground every number, claim, and story in what I told you or what is saved in `context/` and `linkedin-ghostwriter/ideas/inbox.md`. Never invent metrics or anecdotes.
* **No LinkedIn clichés**: avoid hollow hooks, fake humility, forced one-line spacing, and engagement-bait closings unless my past posts use them.
* **Link every change**: end replies that save or update files with a clickable link (for example: `Saved draft: [2026-04-launch.md](linkedin-ghostwriter/drafts/2026-04-launch.md)`).
