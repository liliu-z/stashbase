# SEO Article Writer

Turn real product knowledge, customer questions, and research notes into search-friendly articles—without generic filler or fabricated metrics.

## Core Rule: Grounding & No Fabricated Metrics

* **Never invent search-volume numbers, keyword difficulty scores, CPCs, traffic estimates, or backlink counts.** Only record keyword metrics that the user explicitly pastes or supplies in local files. If metrics were not provided, leave them marked `not provided` or `unverified`.
* **Never invent product features, benchmarks, customer quotes, or citations.** Draw facts from `context/`, local workspace files, or links the user supplies, and ask when something is missing.

## Workflows

| I say | Follow | What to do |
| --- | --- | --- |
| Set me up | `seo-articles/workflows/setup.md` | Capture site, audience, and editorial style one question at a time, skipping facts already in `context/me.md` or `context/profile.md` |
| Plan a brief or outline for… | `seo-articles/workflows/brief.md` | Build a keyword/topic brief and structured outline in `briefs/`, then update `assets/articles.json` |
| Write or draft an article about… | `seo-articles/workflows/write.md` | Draft the article in `drafts/`, verify the on-page SEO checklist, and update `assets/articles.json` |
| Track published / update / audit articles | `seo-articles/workflows/maintain.md` | Update publish status, live URL, internal link notes, and refresh schedule in `assets/articles.json` |
| Open dashboard | `seo-articles/index.html` | Review pipeline status (`brief`, `outline`, `draft`, `published`) backed by `assets/articles.json` |

## Folder Structure

* `seo-articles/context/profile.md` — Target site, audience, brand voice, primary content pillars, and editorial guardrails.
* `seo-articles/briefs/` — Keyword/topic briefs and approved article outlines.
* `seo-articles/drafts/` — Articles in progress with title tag, meta description, and on-page SEO checklist.
* `seo-articles/published/` — Finalized articles and post-publish notes.
* `seo-articles/assets/articles.json` — Structured tracker read by `seo-articles/index.html`.
