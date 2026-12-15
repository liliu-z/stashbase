# Using StashBase

Start with [Start Writing](../README.md#start-a-project): enter a project,
brainstorm with an agent, and begin drafting when ready.

## Choose a Folder and an Agent

The first launch opens at Welcome. Later launches, including a restart to
update, reopen the projects you had open. Open an existing local folder, drop a
folder onto Welcome, create a new project with **Create a project**, or pick a
template in the Gallery and choose **Use in new project**. **Create a project**
lets you name the folder, pick its location with **Change…** (subsequent
projects start where the last one went), and optionally combine one or more
Gallery templates. To find a project's folder later, open the project name at
the top of the sidebar and choose **Show in Finder** (**Show in File Explorer**
on Windows). Chat becomes available inside the project even when the folder is
empty.

Choose Claude, Codex, Antigravity, or the built-in **StashBase Agent**.
Missing external runtimes wait for **Connect Claude**, **Connect Codex**, or
**Connect Antigravity** before installing or signing in. When a newer release
of an installed runtime is available, the model menu and **Settings → Agents**
offer **Update**, which runs the runtime's own updater in place. StashBase
application updates follow **Settings → General → Check for updates
automatically**.

Every agent—including **StashBase Agent**—offers **Auto** and **Turbo**
permission modes, with a user-wide default for new projects in
**Settings → Agents** and independent per-project choices in the composer:

- **Auto:** runs ordinary project reads, searches, writes, safe read-only
  commands, and routine public web reads automatically, and lets approval cards
  remember similar actions for the rest of the chat.
- **Turbo:** runs without asking for approval while keeping protected
  directories (`.git`, `.stashbase`) intact.

Antigravity's chat list lives in StashBase: removing a chat there leaves the
conversation in Antigravity.

If you do not have an external CLI set up, sign in to StashBase from the bottom
of the sidebar or **Settings → Account** to use the built-in **StashBase Agent**
with free monthly credits; no separate CLI installation or model API key is
required.

Start with an idea or question in the project's Chat. When ready, ask the agent
to create an outline or draft, or write directly in a new document. References,
search, and wiki pages are optional; neither a wiki nor background preparation
is required to brainstorm. For a source-filled project, you can ask your agent
to organize references into linked wiki pages. Search always targets one
project, and wiki maintenance runs only when requested.

## Dictate a Message

Click the microphone beside Send in Chat or the Documents agent pane to dictate
in English. Allow system microphone access when requested. Your typed draft
stays visible while a waveform and timer show recording; click Stop to finish.
The completed text is added to your draft once processing ends. Review or undo
it, record another clip, or send it yourself. Dictation never sends a message.

The offline dictation model (~731 MB) downloads on demand—never automatically
at startup. Click the composer microphone or open
**Settings → General → Voice typing** to download it, monitor progress, or
Pause/Resume/Retry. Once prepared, recognition runs offline and audio stays on
your computer; the verified model is reused across app updates.

Leaving a conversation or hiding its pane stops recording and keeps the result
in the original conversation. A failed recording can be retried or discarded;
completed words can be kept when available. Closing with active voice work asks
before discarding it, because unsent chat drafts are not saved across
application exits.

## Read and Work Alongside Chat

Selecting a source opens it alongside the same conversation. The Files sidebar,
persistent tabs, and format-specific viewers let you browse, read, and edit
supported files directly.

- **Cmd/Ctrl+P:** Quick Open—find and open a file in the active project.
- **Cmd/Ctrl+Shift+P** or **F1:** open the Command Palette.
- **Project name at the top of the sidebar:** switch to a recent project, or
  open or create one. Each project opens in its own window.
- **File → New Window** or **Cmd/Ctrl+Shift+N:** work in another window.
- **Cmd/Ctrl+W:** close the active document tab.
- **@ mentions in Chat:** find a file or folder and insert its relative path.
- **Enter while the agent works:** with Claude or Codex, your message joins the
  work in progress and the agent reads it at its next step. **Option/Alt+Enter**
  queues it for after the reply instead. Other agents queue follow-ups for after
  the current reply.

Tool calls and file edits can be reviewed in Chat. Project guidance belongs in
your own `AGENTS.md` or `CLAUDE.md`; StashBase never creates or rewrites them.

Drafting, editing, agent file-change reports, and save-conflict comparisons are
available, along with document diff review: after an agent turn edits files,
choose **Review** in the consolidated **Changed in this turn** card to undo or
keep each change in the document. Changes are already saved when you review
them. **Keep all** leaves the saved file unchanged; **Undo all** restores the
earlier text. Newly created files offer **Open** instead of Review.

Select text in a Markdown document and choose **Heading** on the selection
toolbar to turn it into Text, Heading 1, Heading 2, or Heading 3. Deeper
headings, lists, and quotes are in the `/` menu.

Some files can be listed without being searchable or editable. Preview,
editing, retrieval text, and agent file access vary by format; see the canonical
[Format Capability Matrix](../design-docs/capabilities/project-files.md#format-capability-matrix).

Desktop notifications are configured in **Settings → Notifications** using three
modes: **Off**, **Only when needed** (default—approvals, questions, and
failures while in the background), and **All** (also notifies on completed
turns).

## Schedule Tasks

A scheduled task starts a new chat in its project at a set time every day,
running unattended in the background without opening a hidden window. Use it
for recurring work such as a daily brief.

Choose **Scheduled tasks** under **New chat** in the Chats sidebar, or its
calendar button in the chat pane's header beside a document. The project's task
list takes the chat's place; open any chat to go back. Each task has a name, a
time, the agent that runs it, and what to do: a sentence, a project file
mentioned with `@` (such as a workflow), or both. A task that only mentions a
file asks the agent to follow it. The file is read as it is when the task runs,
and renaming a referenced file updates `.schedules.json` automatically.

The list shows each task's next run (or that it is off) and the outcome of its
latest run: running, completed, failed, or missed, with the reason. A completed
run quotes the start of the agent's last reply so you can check the outcome
without opening the chat. **Run history** below lists recent runs with their
time, outcome, and chat link, along with any days missed because StashBase was
closed or asleep. A run's chat shows a clock icon in the chat list.

- Tasks run only while StashBase is open. A run that cannot start within five
  minutes of its scheduled time (because StashBase was closed or the computer
  slept) never runs late—it is recorded as missed and runs at its next
  occurrence.
- The enable switch beside a task belongs to this computer. Copying a project
  or template, or syncing the folder to another computer, never turns a task on
  automatically.
- **Run now** starts a run immediately without shifting the task's next
  scheduled time, and **Stop** cancels a running task cleanly.
- Scheduled runs execute headlessly in Node using **Turbo** mode (protected
  directories `.git` and `.stashbase` remain protected) and decline clarifying
  questions instead of hanging indefinitely.
- A run's chat is titled with the task and the date, such as
  `Daily brief · Oct 16`, and appears at the top of the chat list. StashBase
  does not steal focus, and background notifications follow your
  **Settings → Notifications** policy.

Tasks are saved in `.schedules.json` at the project root, hidden in Files
unless hidden files are shown and excluded from keyword search. A template can
ship one, and an agent can write it with its file tools:

```json
{
  "tasks": [
    {
      "id": "daily-brief",
      "name": "Daily brief",
      "time": "08:00",
      "prompt": "",
      "files": ["workflows/daily-brief.md"],
      "agent": "claude"
    }
  ]
}
```

`time` is local 24-hour time and `files` lists project-relative paths. `agent`
is `default` (StashBase Agent), `claude`, `codex`, or `antigravity`. The file
also accepts `StashBase Agent`. Leave `agent` out to use the project's agent.
Unknown fields are preserved when you edit a task in the UI.

## Search Your Project

Search (**By keyword**) reads your project's files directly with no search
index. It needs no account or API key and finds saved edits immediately.

Search covers direct text in Markdown, UTF-8 plain text, HTML, JSON, CSV, and
TSV files, searchable worksheet rows in XLSX and ODS workbooks, and prepared
text from PDFs, DOCX files, and OCR'd images. UTF-8 subtitle files (`.srt` and
`.vtt`) are searchable by line, including timestamps. Results point back to the visible
source file (with PDF page numbers and spreadsheet sheet/row locations when
available). Some formats need preparation before their text can be searched;
Search reports readiness, and failed preparation can be retried.

Word documents open in a read-only page view that fits the pane. Use the zoom
controls to inspect a table or image. The preview uses local fonts, page sizes,
headers, footers, and page breaks saved in the file. Automatic pagination and
complex layouts can differ from Word. If the page view cannot be built,
StashBase tries a simpler reading view.

Comment links jump to notes at the end of the document. You and your agent can
search those comments after preparation. Project search skips running headers
and footers. Use Find inside the page view to search them, and open the
original in Word to review tracked changes or confirm the print layout.

Agents search both filenames and file contents in one pass. If Search reports
incomplete results, check the original files before ruling out a match. Large
workbooks can exceed the row or column limits. For a CSV or TSV with an
unsupported encoding, save a copy as UTF-8 and search that copy.

Search by meaning is retired. If you saved an OpenAI or OpenRouter key for it
in an earlier version, StashBase no longer uses or sends that key.

## Preview Recordings

Audio and video files play directly when their codec is supported. Unsupported
files can be opened externally. Media is not prepared, searchable, or readable
as agent/MCP content.

## Manage Access

Folders join the project registry only when you explicitly open or create them.
Removing a project clears StashBase's state for it without deleting its files.

For an external agent client, keep StashBase running and register the
configuration from **Settings → Advanced → External apps (MCP)**. See
[MCP Configuration](mcp-configuration.md) for setup and access boundaries, and
[Your Files and Your Data](../README.md#your-files-and-your-data) for local and
cloud processing boundaries.

## Fillable HTML Forms

Click **New document** at the end of the tab strip to open **New tab**. There,
choose **Create text note** for a blank Markdown document, or
**Create interactive note** for a page you can fill in immediately. Both create
beside the Files selection. Name the new file or folder in Files.

An interactive note has its own folder with `index.html` and `assets/note.json`.
Enter a title and body. Changes save automatically, and the status reports
**Saved** only after saving finishes. Closing the note also settles its
accepted draft. Move or copy the whole folder to keep the page with its data.
`assets` starts collapsed; opening the page does not add a JSON tab. You can
open the data file from Files when needed.

You can also ask an Agent to create an interactive note. Its
`create_interactive_note` tool takes an existing project directory and an
optional note name, creates the same blank starter, and returns the entry and
data paths. The Agent can then customize the page with ordinary file tools.

Pages run in a sandbox: `alert`, `confirm`, and `prompt` are ignored (`confirm`
answers false), so build dialogs into the page itself. StashBase shows the
page's own markup unchanged, and error line numbers match the file.

Authored HTML can use any JSON filename or subdirectory under its own `assets/`.
Supply its relative path to `load`; later updates and saves use that same
binding. A no-argument `load()` uses the same-stem JSON sibling. A loaded page
cannot switch its data file without reopening.

Form authors can use the injected API directly, including in an early script:

```js
const data = (await window.stashbase.data.load('./assets/records.json')) ?? { rows: [] };
renderTable(data);

// Call from a user input handler. Await acknowledgement and show errors.
async function onTableChange(nextData) {
  await window.stashbase.data.update(nextData);
}

// Optional: confirm that the file has been written.
async function onSaveClick() {
  await window.stashbase.data.save();
  showSaved();
}
```

`update` changes the shared draft, and StashBase writes it to the file about
half a second later. `save` resolves only when saving succeeds, and rejects on
failure or conflict. Update and Save must come from a user interaction with the
form. Closing the form or leaving the project also settles its data draft
through the normal document save barrier. A missing JSON loads as `null`; the
first write creates it without replacing a file another writer created in the
meantime. Invalid JSON is an error, not an empty form. Use JSON-compatible
values (no `undefined`, functions, or non-finite numbers). Forms use the JSON
tree limits: 500 KiB, 20,000 nodes, and 80 levels of nesting. Duplicate object
keys are refused so neither value is silently discarded.

Valid changes saved in the JSON editor automatically reload the HTML with the
new data. External JSON changes appear within about two seconds while the form
is visible, or when you return to it. The form's own updates and saves do not
reset it. Unsaved data stays in place, and invalid JSON keeps the last usable
preview. If saving conflicts with a disk change, StashBase opens the JSON
comparison; your draft remains available. A change to the HTML file reloads the
form at once with the same data. Anything typed that the page has not passed to
`update` is lost. Renaming the HTML or moving its whole directory preserves
explicit relative references. If you rename a resource, update its reference in
the HTML too. The interface is supplied only inside StashBase; opening the HTML
in an ordinary browser does not supply it. No `localStorage` is used.
