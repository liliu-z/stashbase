import './__tests__/isolated-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { runWithFolderRoot } from './folder.ts';
import { planRenameLinksAsync, type RenameEntry } from './links.ts';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-links-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** Plans one rename in a fresh project and returns `index.md` as rewritten. */
async function rewrittenIndex(index: string, files: string[], rename: RenameEntry): Promise<string> {
  const root = fs.mkdtempSync(path.join(scratch, 'project-'));
  fs.writeFileSync(path.join(root, 'index.md'), index);
  for (const name of files) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), name);
  }
  return runWithFolderRoot(root, async () => {
    const plan = await planRenameLinksAsync([rename]);
    return plan.find((entry) => entry.fromName === 'index.md')?.newContent ?? index;
  });
}

test('a percent-encoded link follows its renamed target and stays a valid link', async () => {
  assert.equal(
    await rewrittenIndex('[a](My%20Note.md)\n', ['My Note.md'], { kind: 'file', old: 'My Note.md', new: 'Final Note.md' }),
    '[a](Final%20Note.md)\n',
  );
  assert.equal(
    await rewrittenIndex('[a](Old%20Folder/plan.md#goals)\n', ['Old Folder/plan.md'], { kind: 'folder', old: 'Old Folder', new: 'New Folder' }),
    '[a](New%20Folder/plan.md#goals)\n',
  );
});

test('renaming a plain link target to a spaced name writes an encoded destination', async () => {
  assert.equal(
    await rewrittenIndex('[h](plain.md "Title")\n<a href="plain.md">h</a>\n', ['plain.md'], { kind: 'file', old: 'plain.md', new: "Bob's (draft) #1.md" }),
    "[h](Bob's%20%28draft%29%20%231.md \"Title\")\n<a href=\"plain.md\">h</a>\n",
  );
});

test('non-ASCII names stay readable and encoded separators are not followed', async () => {
  assert.equal(
    await rewrittenIndex('[d](笔记.md)\n', ['笔记.md'], { kind: 'file', old: '笔记.md', new: '新 笔记.md' }),
    '[d](新%20笔记.md)\n',
  );
  // `a%2Fb.md` is not a link to `a/b.md` in the reader, so a rename of that
  // file must not touch it.
  assert.equal(
    await rewrittenIndex('[s](a%2Fb.md)\n', ['a/b.md'], { kind: 'file', old: 'a/b.md', new: 'a/c.md' }),
    '[s](a%2Fb.md)\n',
  );
});

test('HTML links decode before matching and escape their own delimiters when rewritten', async () => {
  const root = fs.mkdtempSync(path.join(scratch, 'project-'));
  fs.writeFileSync(path.join(root, 'page.html'), `<a href="My%20Note.md">n</a>`);
  fs.writeFileSync(path.join(root, 'My Note.md'), 'note');
  const plan = await runWithFolderRoot(root, () =>
    planRenameLinksAsync([{ kind: 'file', old: 'My Note.md', new: `It's done.md` }]));
  assert.equal(plan[0]?.newContent, `<a href="It%27s%20done.md">n</a>`);
});

test('angle-bracket destinations follow a rename and keep their form', async () => {
  assert.equal(
    await rewrittenIndex('[c](<My Note.md> "Title")\n![i](<img/old pic.png>)\n', ['My Note.md'], { kind: 'file', old: 'My Note.md', new: 'Final <v2> Note.md' }),
    '[c](<Final %3Cv2%3E Note.md> "Title")\n![i](<img/old pic.png>)\n',
  );
});

test('single-quoted and parenthesised titles no longer hide a link from a rename', async () => {
  assert.equal(
    await rewrittenIndex("[e](other.md 'Title')\n[p](other.md (Title))\n", ['other.md'], { kind: 'file', old: 'other.md', new: 'next.md' }),
    "[e](next.md 'Title')\n[p](next.md (Title))\n",
  );
});

test('balanced parentheses in a destination are part of the path', async () => {
  assert.equal(
    await rewrittenIndex('[f](paren(1).md) and (see [g](paren(1).md))\n', ['paren(1).md'], { kind: 'file', old: 'paren(1).md', new: 'paren(2).md' }),
    '[f](paren%282%29.md) and (see [g](paren%282%29.md))\n',
  );
});

test('an HTML href may contain the other quote character', async () => {
  const root = fs.mkdtempSync(path.join(scratch, 'project-'));
  fs.writeFileSync(path.join(root, 'page.html'), `<a href="It's.md">a</a><a href='say "hi".md'>b</a>`);
  fs.writeFileSync(path.join(root, "It's.md"), 'note');
  const plan = await runWithFolderRoot(root, () =>
    planRenameLinksAsync([{ kind: 'file', old: "It's.md", new: 'Final.md' }]));
  assert.equal(plan[0]?.newContent, `<a href="Final.md">a</a><a href='say "hi".md'>b</a>`);
});


test('rename preserves literal link examples inside inline, fenced and indented code', async () => {
  const literals = [
    String.raw`\[example](<old.md>)`,
    '[example]\\(<old.md>)',
    '`[example](<old.md>)`',
    '``[example](old.md) ` more``',
    '~~~md\n[example](<old.md>)\n~~~',
    '```md\n[example](old.md)\n```',
    '    [example](<old.md>)',
    '> ```md\n> [example](<old.md>)\n> ```',
    '```md\n[example](<old.md>)',
  ];
  for (const literal of literals) {
    const input = '[live](<old.md>)\n\n' + literal + '\n';
    assert.equal(
      await rewrittenIndex(input, ['old.md'], { kind: 'file', old: 'old.md', new: 'new.md' }),
      '[live](<new.md>)\n\n' + literal + '\n',
    );
  }
});

test('markup entities identify their rendered target and renamed entity-looking names stay literal', async () => {
  const root = fs.mkdtempSync(path.join(scratch, 'project-'));
  const html = `<a href="It's&copy;.md?view=a&amp;b=2#part">n</a>`;
  fs.writeFileSync(path.join(root, 'page.html'), html);
  fs.writeFileSync(path.join(root, "It's©.md"), 'actual target');
  fs.writeFileSync(path.join(root, "It's&copy;.md"), 'unrelated literal file');
  const plan = (old: string, name: string) => runWithFolderRoot(root, () =>
    planRenameLinksAsync([{ kind: 'file', old, new: name }]));
  assert.equal((await plan("It's&copy;.md", 'Unrelated.md')).length, 0);
  assert.equal((await plan("It's©.md", 'Next&copy;.md'))[0]?.newContent,
    `<a href="Next%26copy;.md?view=a&amp;b=2#part">n</a>`);
  assert.equal(
    await rewrittenIndex('[a](<Old&copy; Note.md> "Title")\n', ['Old© Note.md'],
      { kind: 'file', old: 'Old© Note.md', new: 'New&copy; Note.md' }),
    '[a](<New%26copy; Note.md> "Title")\n',
  );
  assert.equal(
    await rewrittenIndex(String.raw`[a](old.md?value=a\*b&amp;c=2#part)` + '\n', ['old.md'],
      { kind: 'file', old: 'old.md', new: 'new.md' }),
    String.raw`[a](new.md?value=a\*b&amp;c=2#part)` + '\n',
  );
});

test('HTML rename follows actual href attributes, preserving script and comment examples', async () => {
  const root = fs.mkdtempSync(path.join(scratch, 'project-'));
  const literal = `<script>const example = '<a href="It\'s.md">';</script><!-- <a href="It's.md"> -->`;
  fs.writeFileSync(path.join(root, 'page.html'), literal + `<a data-href="It's.md" href="other.md">other</a><a href="It's.md">live</a><a href="other.md" href="It's.md">duplicate</a>`);
  fs.writeFileSync(path.join(root, "It's.md"), 'note');
  const plan = await runWithFolderRoot(root, () => planRenameLinksAsync([{ kind: 'file', old: "It's.md", new: 'Next.md' }]));
  assert.equal(plan[0]?.newContent, literal + `<a data-href="It's.md" href="other.md">other</a><a href="Next.md">live</a><a href="other.md" href="It's.md">duplicate</a>`);
});

test('HTML preview resources follow a renamed companion folder using their document base', async () => {
  const root = fs.mkdtempSync(path.join(scratch, 'project-'));
  const page = '<base href="./"><img src="page_files/photo.png"><script src="page_files/app.js"></script>'
    + '<link rel="stylesheet" href="page_files/site.css"><img src="https://example.test/page_files/photo.png">';
  fs.writeFileSync(path.join(root, 'page.html'), page);
  const plan = await runWithFolderRoot(root, () => planRenameLinksAsync([
    { kind: 'file', old: 'page.html', new: 'renamed.html' },
    { kind: 'folder', old: 'page_files', new: 'renamed_files' },
  ]));
  assert.equal(plan[0]?.newContent, '<base href="./"><img src="renamed_files/photo.png">'
    + '<script src="renamed_files/app.js"></script><link rel="stylesheet" href="renamed_files/site.css">'
    + '<img src="https://example.test/page_files/photo.png">');
});

test('an inert template base and padding around an HTML URL do not break the companion move', async () => {
  const root = fs.mkdtempSync(path.join(scratch, 'project-'));
  const template = '<template><template><base href="https://example.test/"></template></template>';
  fs.writeFileSync(path.join(root, 'page.html'), `${template}<img src=" \tpage_files/photo.png?v=1  ">`);
  const plan = await runWithFolderRoot(root, () => planRenameLinksAsync([
    { kind: 'file', old: 'page.html', new: 'renamed.html' },
    { kind: 'folder', old: 'page_files', new: 'renamed_files' },
  ]));
  assert.equal(plan[0]?.newContent, `${template}<img src=" \trenamed_files/photo.png?v=1  ">`);
});


test('a file that is not valid UTF-8 is skipped and reported, not fatal to the plan', async () => {
  const root = fs.mkdtempSync(path.join(scratch, 'project-'));
  fs.writeFileSync(path.join(root, 'index.md'), '[plan](plan.md)\n');
  fs.writeFileSync(path.join(root, 'plan.md'), 'plan');
  // Windows-1252 HTML: "–" and "€" are single bytes that are not valid UTF-8.
  fs.writeFileSync(path.join(root, 'legacy.htm'), Buffer.from('<a href="plan.md">plan \x96 \x80</a>', 'latin1'));
  const skipped: string[] = [];
  const plan = await runWithFolderRoot(root, () =>
    planRenameLinksAsync([{ kind: 'file', old: 'plan.md', new: 'final.md' }], skipped));
  assert.deepEqual(plan.map((entry) => [entry.fromName, entry.newContent]), [['index.md', '[plan](final.md)\n']]);
  assert.deepEqual(skipped, ['legacy.htm']);
});

test('entity-spelled query and fragment delimiters retain their original bytes', async () => {
  const root = fs.mkdtempSync(path.join(scratch, 'project-'));
  fs.writeFileSync(path.join(root, 'page.html'), '<a href="old.md&#63;view=a&amp;b=2&#35;part">n</a>');
  fs.writeFileSync(path.join(root, 'old.md'), 'target');
  const plan = await runWithFolderRoot(root, () => planRenameLinksAsync([{ kind: 'file', old: 'old.md', new: 'new.md' }]));
  assert.equal(plan[0]?.newContent, '<a href="new.md&#63;view=a&amp;b=2&#35;part">n</a>');
});

test('renaming a referenced file updates structured files[] and exact @mentions in .schedules.json while keeping prose and unknown fields intact', async () => {
  const root = fs.mkdtempSync(path.join(scratch, 'project-'));
  fs.writeFileSync(path.join(root, 'guide.md'), '# Guide\n');
  fs.writeFileSync(path.join(root, 'index.md'), 'See [Guide](guide.md).\n');
  fs.writeFileSync(
    path.join(root, '.schedules.json'),
    JSON.stringify({
      version: 1,
      templateNote: 'keep-me',
      tasks: [
        {
          id: 'daily',
          name: 'Daily',
          time: '08:00',
          prompt: 'Follow @guide.md and keep prose mentioning guide.md untouched.',
          files: ['guide.md'],
          customField: true,
        },
      ],
    }, null, 2),
  );
  const plan = await runWithFolderRoot(root, () =>
    planRenameLinksAsync([{ kind: 'file', old: 'guide.md', new: 'rules.md' }]),
  );
  assert.deepEqual(plan.map((entry) => entry.fromName), ['index.md', '.schedules.json']);
  const updatedSchedule = JSON.parse(plan[1]!.newContent);
  assert.equal(updatedSchedule.templateNote, 'keep-me');
  assert.equal(updatedSchedule.tasks[0].customField, true);
  assert.deepEqual(updatedSchedule.tasks[0].files, ['rules.md']);
  assert.equal(
    updatedSchedule.tasks[0].prompt,
    'Follow @rules.md and keep prose mentioning guide.md untouched.',
  );
});

test('renaming a scheduled task file rewrites @mentions beside ASCII/CJK punctuation and parentheses without touching longer names or emails', async () => {
  const root = fs.mkdtempSync(path.join(scratch, 'project-'));
  fs.writeFileSync(path.join(root, 'draft.md'), '# Draft\n');
  fs.writeFileSync(
    path.join(root, '.schedules.json'),
    JSON.stringify({
      version: 1,
      tasks: [
        {
          id: 'punct',
          name: 'Punctuation',
          time: '08:00',
          prompt: [
            'Read @draft.md.',
            'Read @draft.md, then edit.',
            '审阅 @draft.md。',
            'Review (@draft.md) and （@draft.md）.',
            'Ignore @draft.md.bak, @draft.md-2, and user@draft.md.',
          ].join(' '),
          files: ['draft.md'],
        },
      ],
    }, null, 2),
  );
  const plan = await runWithFolderRoot(root, () =>
    planRenameLinksAsync([{ kind: 'file', old: 'draft.md', new: 'q3-draft.md' }]),
  );
  assert.deepEqual(plan.map((entry) => entry.fromName), ['.schedules.json']);
  const updatedSchedule = JSON.parse(plan[0]!.newContent);
  assert.deepEqual(updatedSchedule.tasks[0].files, ['q3-draft.md']);
  assert.equal(
    updatedSchedule.tasks[0].prompt,
    [
      'Read @q3-draft.md.',
      'Read @q3-draft.md, then edit.',
      '审阅 @q3-draft.md。',
      'Review (@q3-draft.md) and （@q3-draft.md）.',
      'Ignore @draft.md.bak, @draft.md-2, and user@draft.md.',
    ].join(' '),
  );
});

test('wrapped inline links and active reference definitions follow target renames while ignoring duplicates and code', async () => {
  const input = [
    '[inline](quote.md#pricing)',
    '[wrapped](',
    '  quote.md#pricing "Title"',
    ')',
    '![wrapped img](',
    '  <quote.md#pricing>',
    ')',
    'Primary [first][evidence] and [second][evidence].',
    '',
    String.raw`\[literal]: quote.md#pricing`,
    '```md',
    '[code]: quote.md#pricing',
    '```',
    '',
    '[evidence]: <quote.md#pricing> "Primary"',
    '[EVIDENCE]: quote.md#pricing "Shadowed duplicate"',
    '[wrapped-def]:',
    '  quote.md#pricing',
    "  'Notes'",
    '',
  ].join('\n');

  const expected = [
    '[inline](quote-v2.md#pricing)',
    '[wrapped](',
    '  quote-v2.md#pricing "Title"',
    ')',
    '![wrapped img](',
    '  <quote-v2.md#pricing>',
    ')',
    'Primary [first][evidence] and [second][evidence].',
    '',
    String.raw`\[literal]: quote.md#pricing`,
    '```md',
    '[code]: quote.md#pricing',
    '```',
    '',
    '[evidence]: <quote-v2.md#pricing> "Primary"',
    '[EVIDENCE]: quote.md#pricing "Shadowed duplicate"',
    '[wrapped-def]:',
    '  quote-v2.md#pricing',
    "  'Notes'",
    '',
  ].join('\n');

  assert.equal(
    await rewrittenIndex(input, ['quote.md'], { kind: 'file', old: 'quote.md', new: 'quote-v2.md' }),
    expected,
  );
});

test('moving a note into a folder with a same-named sibling rewrites wrapped inline links and reference definitions cleanly', async () => {
  const root = fs.mkdtempSync(path.join(scratch, 'project-'));
  fs.mkdirSync(path.join(root, 'drafts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'archive'), { recursive: true });
  fs.writeFileSync(path.join(root, 'drafts', 'quote.md'), '# Approved\n\n**1,200**\n');
  fs.writeFileSync(path.join(root, 'archive', 'quote.md'), '# Older\n\n**700**\n');
  const briefBefore = [
    '[Inline quote](quote.md#pricing)',
    '',
    '[Wrapped quote](',
    '  quote.md#pricing',
    ')',
    '',
    'First [claim][evidence] and second [point][evidence].',
    '',
    '[evidence]: <quote.md#pricing>',
    '[EVIDENCE]: quote.md#pricing',
    '',
  ].join('\r\n');
  fs.writeFileSync(path.join(root, 'drafts', 'brief.md'), briefBefore);

  const plan = await runWithFolderRoot(root, () =>
    planRenameLinksAsync(
      [{ kind: 'file', old: 'drafts/brief.md', new: 'archive/brief.md' }],
      [],
      'drafts/brief.md',
    ),
  );
  assert.equal(plan.length, 1);
  assert.equal(plan[0]?.fromName, 'drafts/brief.md');
  assert.equal(plan[0]?.toName, 'archive/brief.md');
  assert.equal(plan[0]?.changes, 3);
  assert.equal(
    plan[0]?.newContent,
    [
      '[Inline quote](../drafts/quote.md#pricing)',
      '',
      '[Wrapped quote](',
      '  ../drafts/quote.md#pricing',
      ')',
      '',
      'First [claim][evidence] and second [point][evidence].',
      '',
      '[evidence]: <../drafts/quote.md#pricing>',
      '[EVIDENCE]: quote.md#pricing',
      '',
    ].join('\r\n'),
  );
});
