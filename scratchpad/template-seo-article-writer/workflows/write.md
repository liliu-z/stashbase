# Workflow: Draft Article & On-Page SEO Checklist

Turn an approved brief or topic into a clear, readable draft in `drafts/<slug>.md` and verify the on-page SEO checklist.

## Grounding Rule

Never invent statistics, search volumes, benchmarks, or case studies. Flag any `[NEED INPUT: ...]` placeholder explicitly instead of making up facts.

## Steps

1. **Read context**: Read the matching file in `briefs/` (if one exists) and [profile.md](../context/profile.md).
2. **Draft the article** in `drafts/<slug>.md`:
   * Include frontmatter or header metadata: `Title Tag`, `Meta Description`, `Slug`, `Primary Keyword`, `Status: draft`.
   * Write a direct opening that answers the reader's core question quickly.
   * Follow a clean `H1` -> `H2` -> `H3` hierarchy with scannable paragraphs, concrete examples, and clear takeaways.
   * Include natural internal links from `context/profile.md` without keyword stuffing.
3. **Run the On-Page SEO Checklist** (include at the bottom of the draft or in your reply):
   * [ ] Primary keyword appears naturally in title tag, `H1`, opening paragraph, and URL slug.
   * [ ] Title tag is concise (~50–60 chars) and compelling without clickbait.
   * [ ] Meta description is clear (~140–160 chars) and summarizes concrete value.
   * [ ] Headings follow sequential hierarchy (`H1` once, `H2`, `H3`) without skipped levels.
   * [ ] Every factual claim and metric is verified from user/workspace sources (zero invented numbers).
   * [ ] Internal links and clear reader next step / CTA are included.
4. **Update tracker**: Set `"status": "draft"`, update `draftPath` and `checklistComplete` in [assets/articles.json](../assets/articles.json).
5. **Link changed files** in your reply.
