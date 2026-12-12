import { describe, expect, it } from 'vitest';
import { dateRange, makeStory, type Report } from './story';
import { storyHtml } from './export';

const empty: Report = {
  start: '2024-02-01', end: '2024-02-29',
  models: [], hours: {}, days: {}, chats: [], chatCount: 0,
  largest: null, longest: null, replayed: 0, partial: false, handoffs: null,
};

describe('Wrapped calendar periods', () => {
  it('includes the whole leap month when generated on its last day', () => {
    expect(dateRange(1, new Date(2024, 1, 29))).toEqual({ start: '2024-02-01', end: '2024-02-29' });
  });
  it('covers trailing months across a year boundary', () => {
    expect(dateRange(3, new Date(2026, 0, 15))).toEqual({ start: '2025-10-16', end: '2026-01-15' });
  });
});

it('shows the empty state for days without activity', () => {
  expect(makeStory(empty, ['messages'], 'en', '16:9').slides).toHaveLength(0);
});

it('uses anonymous ranking labels and exports only the selected sections', () => {
  const model = '<private-test-model>';
  const report: Report = {
    ...empty,
    chats: [{ agent: 'Codex', messages: 4 }], chatCount: 1,
    models: [{ agent: 'Codex', model, counts: [10, 2, 0, 0], cost: null }],
  };
  const story = makeStory(report, ['chats'], 'tr', '9:16');
  expect(story.slides).toHaveLength(1);
  expect(story.slides[0].rows[0]).toEqual({ label: '#01', n: 4, display: '4' });
  const html = storyHtml(story);
  expect(html).toContain('Sohbet sıralaması');
  expect(html).not.toContain('private-test-model');
  const htmlWithModels = storyHtml(makeStory(report, ['models'], 'en', '16:9'));
  expect(htmlWithModels).not.toContain(model);
  expect(htmlWithModels).toContain('&lt;private-test-model&gt;');
});
