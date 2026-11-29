import { describe, expect, it } from 'vitest';

import {
  backendMessageText,
  describeArgs,
  knowledgeLookup,
  LOOKUP_LIMITS,
  matchesFrom,
  toolLookup,
} from '../src/agent/lookups.js';
import { KnowledgeBase, type Hit } from '../src/knowledge/index.js';

const kb = KnowledgeBase.load();
// Saturday 28 November 2026, 1:30pm in Melbourne.
const NOW = new Date('2026-11-28T02:30:00Z');
const ask = (text: string, exclude?: Set<string>) => kb.traceAsync([{ role: 'user', text }], { now: NOW, exclude });

describe('knowledge lookup cards', () => {
  it('shows the answers Chloe was given, with the search behind them', async () => {
    const trace = await ask('how much is putt putt');
    expect(trace.query).toBe('how much is putt putt');
    expect(trace.semantic).toBe(false); // no embedder: keyword search
    expect(trace.hits.length).toBeGreaterThan(0);
    expect(trace.context?.text).toContain('$24');

    const card = knowledgeLookup(trace, { sent: true });
    expect(card).toMatchObject({ kind: 'note', query: 'how much is putt putt', mode: 'keyword', sent: true, text: trace.context!.text });
    const given = card.matches!.filter((m) => m.status === 'given').map((m) => m.id);
    expect(given).toEqual(trace.context!.faqIds);
    expect(card.matches!.find((m) => m.status === 'given')?.a).toContain('$24');
  });

  it('marks answers already given earlier in the call', async () => {
    const first = await ask('how much is putt putt');
    const earlier = new Set(first.context!.faqIds);
    const again = await ask('how much is putt putt', earlier);
    expect(again.context?.faqIds ?? []).not.toContain(first.context!.faqIds[0]);
    const card = knowledgeLookup(again, { sent: false, earlier });
    expect(card.sent).toBe(false);
    expect(card.matches!.find((m) => m.id === first.context!.faqIds[0])?.status).toBe('earlier');
    expect(card.matches!.some((m) => m.status === 'given')).toBe(false);
  });

  it('carries the opening hours added to a note', async () => {
    const trace = await ask('what time are you open on Saturday');
    expect(trace.context?.hoursText).toMatch(/^Opening hours:/);
    expect(knowledgeLookup(trace, { sent: true }).hours).toBe(trace.context!.hoursText);
  });

  it('flags a caller giving their details, which gets no answers', async () => {
    const trace = await ask("My name's Jake, my mobile is 0412 345 678");
    expect(trace.details).toBe(true);
    expect(trace.context).toBeUndefined();
    expect((await ask('how much is putt putt')).details).toBe(false);
  });

  it('answers the search tool with the fallback when nothing fits', async () => {
    const { text, trace } = await kb.searchFaqTraced('zebra quantum blueprint', NOW);
    expect(trace.context).toBeUndefined();
    expect(text).toMatch(/^No approved answer matches/);
  });

  it('keeps every given answer but caps the other candidates', () => {
    const hit = (id: string, score: number): Hit => ({
      entry: { id, topic: 'T', q: `q${id}`, a: 'x'.repeat(2000) } as Hit['entry'],
      score,
      lexical: 0,
      coverage: 0,
    });
    const hits = ['a', 'b', 'c', 'd', 'e', 'f'].map((id, i) => hit(id, 1 - i / 10));
    const matches = matchesFrom(hits, ['f'], new Set(['a']));
    expect(matches.map((m) => [m.id, m.status])).toEqual([
      ['a', 'earlier'],
      ['b', 'unused'],
      ['c', 'unused'],
      ['d', 'unused'],
      ['f', 'given'],
    ]);
    expect(matches[0].a.length).toBe(LOOKUP_LIMITS.answer);
    expect(matches[0].score).toBe(1);
  });
});

describe('tool and back-office cards', () => {
  it('shows tool arguments as readable pairs', () => {
    expect(describeArgs('{"date":"2026-12-26","schedule":"venue","note":""}')).toBe('date: 2026-12-26, schedule: venue');
    expect(describeArgs('{"headcount":40,"flags":["a"]}')).toBe('headcount: 40, flags: ["a"]');
    expect(describeArgs('not json')).toBe('not json');
  });

  it('keeps what a tool returned, marking errors', () => {
    expect(toolLookup('lookup_hours', '{"date":"2026-12-26"}', 'On 2026-12-26 the venue opens at 11am.')).toEqual({
      kind: 'tool',
      tool: 'lookup_hours',
      query: 'date: 2026-12-26',
      text: 'On 2026-12-26 the venue opens at 11am.',
      sent: true,
    });
    expect(toolLookup('transfer_call', '{}', 'boom', true).text).toBe('Error: boom');
    expect(toolLookup('end_call', '{}').text).toBeUndefined();
    // The framework hands tool results over JSON-encoded.
    expect(toolLookup('save_lead', '{}', '"Lead saved. Tell the caller the team will call them back."').text).toBe(
      'Lead saved. Tell the caller the team will call them back.',
    );
    expect(toolLookup('lookup_hours', '{}', '{"status":"current"}').text).toBe('{"status":"current"}');
  });

  it("reads the back office's written answer from a message item", () => {
    const item = { type: 'message', content: [{ type: 'output_text', text: 'Kids drive from 7 ' }, { type: 'output_text', text: 'years old.' }] };
    expect(backendMessageText(item)).toBe('Kids drive from 7 years old.');
    expect(backendMessageText({ type: 'message' })).toBeUndefined();
    expect(backendMessageText({ type: 'message', content: [{ type: 'output_text', text: '  ' }] })).toBeUndefined();
    expect(backendMessageText(undefined)).toBeUndefined();
  });
});
