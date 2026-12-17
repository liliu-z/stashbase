# Workflow: Keyword/Topic Brief & Outline

Create a grounded SEO brief and structured outline before drafting.

## Grounding Rule

Never invent search-volume numbers, keyword difficulty, traffic forecasts, or SERP statistics. Use only figures provided directly by the user or saved in local files. If a metric is unknown, write `not provided`.

## Steps

1. **Confirm topic and target query**: Ask only for missing essentials (primary topic/query, target reader intent, and goal).
2. **Gather real facts**: Check `context/` and related workspace files for real product details, examples, and internal link targets.
3. **Write the brief** in `briefs/<slug>.md` with:
   * Primary keyword / topic and search intent (informational, comparison, how-to, commercial).
   * Secondary keywords / related questions (no fabricated volume numbers).
   * User-supplied metrics (or `not provided`).
   * Target reader, angle, and unique proof/examples from the user's real work.
   * Proposed title options, URL slug, and meta description draft.
   * Structured `H1` / `H2` / `H3` outline with key points per section.
   * Planned internal links.
4. **Update tracker**: Add or update the entry in [assets/articles.json](../assets/articles.json) with `"status": "brief"` (or `"outline"` once the outline is approved).
5. **Link changed files** in your reply and ask if the user wants to refine the outline or move to [workflows/write.md](write.md).
