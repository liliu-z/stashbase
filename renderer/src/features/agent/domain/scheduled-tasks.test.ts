import { describe, expect, it } from 'vite-plus/test';

import { derivedTaskName, scheduleLabel, taskDraft, type ScheduledTask } from './scheduled-tasks';

const task = (prompt: string, files: string[]): ScheduledTask => ({
  agent: null,
  enabled: false,
  files,
  id: 'brief',
  name: 'Brief',
  nextRunAt: null,
  problem: null,
  prompt,
  runs: [],
  time: '08:00',
});

describe('scheduled task requests', () => {
  it('shows every named file as a mention in the form', () => {
    expect(taskDraft(task('', ['workflows/brief.md'])).prompt).toBe('@workflows/brief.md');
    expect(taskDraft(task('Pull topics.', ['a.md', 'b.md'])).prompt).toBe(
      'Pull topics. @a.md @b.md',
    );
    expect(taskDraft(task('Use @a.md.', ['a.md'])).prompt).toBe('Use @a.md.');
    expect(taskDraft(task('审阅（@a.md）。', ['a.md'])).prompt).toBe('审阅（@a.md）。');
    expect(taskDraft(task('Use @a.md.bak.', ['a.md'])).prompt).toBe('Use @a.md.bak. @a.md');
  });

  it('quotes a time the file states badly instead of reading another time into it', () => {
    expect(scheduleLabel('08:05', 'en-US')).toBe('Every day at 8:05 AM');
    expect(scheduleLabel('25:00', 'en-US')).toBe('Every day at 25:00');
    expect(scheduleLabel('08:60', 'en-US')).toBe('Every day at 08:60');
  });

  it('derives a default task name from the first non-blank line or mentioned file', () => {
    expect(derivedTaskName('  Summarize today’s notes\nWith bullet points.', [])).toBe(
      'Summarize today’s notes',
    );
    expect(derivedTaskName('', ['workflows/daily-brief.md'])).toBe('daily-brief');
    expect(derivedTaskName('', [])).toBe('');
  });
});
