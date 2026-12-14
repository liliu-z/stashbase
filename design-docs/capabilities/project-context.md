# Project Context

## Scope

Documents, search, built-in agents, and external MCP clients can use project
material as evidence. Preparation and indexing are optional support for writing;
an empty project and a conversation without references are valid.

## Preparation and Evidence

- Keep original sources authoritative. Extracted text and indexes stay hidden;
  agent-written documents remain ordinary project files.
- Apply search and preparation exclusions within the selected project. A project
  remains searchable when its parent path is hidden, including a cloud drive's
  internal mount path; hidden directories inside the project stay excluded.
- Publish only complete, current preparation output. Partial, stale, cancelled,
  or orphaned output cannot serve as evidence. Empty completed OCR, including a
  textless PDF, is a valid non-searchable result; an OCR execution failure is not.
  PDFs with missing extracted text try local OCR without changing the original.
  If a PDF batch times out or its process exits before finishing, preparation
  tries once in a fresh process using the existing text layer. A page with no
  readable layer keeps preparation failed. When rich DOCX conversion fails or
  produces no content, preparation can use the document's plain text.
  The [format matrix](project-files.md#format-capability-matrix)
  defines which sources participate.
- Preview, preparation, and semantic-index readiness are separate. A file is
  discovered, prepared and readable without the search index: an unavailable,
  slow or failing index never delays or fails preparation. Background work
  prioritizes interaction without blocking unrelated documents or conversation.
  Image OCR only adds search text, so the image viewer says nothing about its
  progress or result; PDF and DOCX viewers show their preparation state.
- Local PDF/OCR components download on first demand and work offline thereafter.
  Updating the app reuses an installed component when that component is unchanged.
  Failed setup offers retry beside a waiting document, or one retry on next launch.
  Cancelled source demand cannot silently resume; independently requested component
  installation may continue. Downloads do not send source bytes or steal focus.
- An unsupported native component is a capability limitation, not a setup retry.
  Explain the limitation without downloading incompatible binaries or blocking
  project browsing and editing. Search can be unavailable on systems where its
  native backend cannot run; neither search mode may pretend to succeed there.
- Startup verifies local database loading, disk read/write, and preparation-state
  access before project work begins. A failure explains recovery appropriate to
  the installed app or source checkout, while browsing and editing remain available.
  Checks preserve existing data; relaunch verifies repairs.
- Explicit source cancellation remains stopped until Reprocess. Shutdown interruption
  is recoverable. Storage failure must not report durable cancellation or silently
  restart work whose state cannot be established.
- A full disk is a problem with the machine, not the file. The failure names the
  remedy, and preparation stops starting files until there is room again. The
  affected files then resume on their own instead of each needing Reprocess.
- Folder reconciliation retries a recorded PDF/OCR extraction failure once when
  the managed extractor changes. The native retry is claimed when the replacement
  extractor is ready. Failures without a recorded runtime identity use the
  first observed manifest as their baseline.

## Retrieval and Access Differences

Agents prefer StashBase discovery for project documents, without a mandatory
search or directory listing before reading a known path. Native reads and
searches can cover unavailable tools or material outside their coverage, such
as code and configuration. Prepared text is the source for project PDFs, DOCX,
and XLSX; text that lacks what the task needs, such as charts, layout, or
formulas, or a request for original-source analysis, permits inspecting the
original content with native tools. A format StashBase cannot read, or a failed
preparation, is reported to the user with its remedy rather than worked around
with agent-written parsers, installed packages, or converters, unless the user
asks for that. These choices preserve the requested scope, file-write intent, and
runtime permissions, including for installations. When prepared text is
unavailable, the read distinguishes work actually scheduled, stopped preparation
with its last reason, and missing preparation with no active work. For stopped
or missing preparation it suggests Reprocess or reading the original.

| Caller or mode | Required behavior |
|---|---|
| By keyword | The only search mode. Works without an account, setup, or a search index. Project Search and Agent `search_project` share one filename matcher alongside direct keyword content matching (returning matching filenames in **Files** / `file_matches` and content hits in **Content** / `hits`): a saved edit is found at once, and a prepared file is found as soon as its preparation completes. Sensitive-path filtering runs before `topK` budgeting, bounded Agent results allocate `topK` round-robin across matching files, and HTML/DOCX search line numbers map back to the underlying HTML source lines read by `read_file`. `Cmd+P` Quick Open and `Cmd+F` Find in document remain available. |
| Agent context | Always bound to the conversation's project. |
| External MCP | Select one authorized registered project explicitly. |
| Tool search without an explicit mode | Keyword search. A request for the retired `semantic` mode gets a clear error naming keyword search; it is never silently changed. |

A project-bound Chat may omit the search tool's project parameter. The runtime
carries the Chat's identity to the tool host, which supplies its bound project;
the agent does not need to repeat the folder in each call.

Search by meaning was retired (2026-12-10). A search-by-meaning key saved by an
earlier version stays in the settings file untouched but is never read or sent
to a provider. StashBase Agent credits never configure search.

## Failure and Recovery

Every result resolves to an authorized visible source with its available locator.
Visibility alone does not grant retrieval or tool access. Missing results,
invalid identity, and failures never broaden project scope.

Keep empty results distinct from failed or partial work. Withhold known-stale
evidence, show remaining usable results, and recover the affected preparation. Bounded reads identify their extent.

Concurrent sync requests for one project share a scan and its result. An Agent
write or a file Reprocess requires a scan that starts after the request. Later requests can share
that scan, and focusing the window leaves the Agent's request active.

An unreadable child directory must not stop other readable files from updating.
Skip that subtree, retain its existing prepared state, and identify the
directory in the project's Search warning with a retry action, including when
only keyword search is configured. Missing inventory is not proof of deletion.
After access returns, Retry uses a fresh scan. It updates or removes retained
entries normally and clears the warning after a successful run. A child
directory that disappears during the scan, for example because the reader moved
it, counts as removed while the project root is still present. An unreadable or
missing project root or unexpected scan failure still stops reconciliation
without cleaning unseen files.

## Related Journeys

[J04](../journeys/README.md#j04-prepare-a-hard-to-read-file),
[J05](../journeys/README.md#j05-search-and-open-source-evidence),
[J08](../journeys/README.md#j08-connect-an-external-agent-through-mcp),
[J10](../journeys/README.md#j10-turn-a-local-project-into-durable-agent-assisted-work),
[J12](../journeys/README.md#j12-build-wiki-pages-from-a-local-folder).

Implementation: [preparation and retrieval](../../code-review/architecture.md#preparation-and-retrieval).
Credentials: [Account and Settings](account-settings.md).
