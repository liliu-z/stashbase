# Workflow: Publish Tracker & Article Maintenance

Keep published articles accurate, linked, and tracked without fabricating analytics.

## Steps

1. **Mark an article published**:
   * Move or copy the final markdown into `published/<slug>.md` (or update its frontmatter).
   * Update [assets/articles.json](../assets/articles.json) with `"status": "published"`, `publishedAt` (`YYYY-MM-DD`), `publishedUrl`, and `lastReviewedAt`.
2. **Refresh or audit an existing article**:
   * Check for outdated product details, broken internal links, missing sections, or new user-supplied performance notes.
   * Never invent traffic, ranking, or CTR numbers; record only metrics the user shares.
   * Update the draft/published file and set `lastReviewedAt` in [assets/articles.json](../assets/articles.json).
3. **Link changed files** in your reply.
