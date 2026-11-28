import { llm } from '@livekit/agents';
import { describe, expect, it } from 'vitest';

import { withKnowledge } from '../src/agent/receptionist.js';
import { HoursCalendar, spokenTime } from '../src/knowledge/calendar.js';
import { evaluate, loadEvalCases, loadQueryVectors } from '../src/knowledge/eval.js';
import { Embedder, KnowledgeBase } from '../src/knowledge/index.js';
import { tokenize } from '../src/knowledge/text.js';
import { KNOWLEDGE_DIR } from '../src/paths.js';

const kb = KnowledgeBase.load();
// Saturday 28 November 2026, 1:30pm in Melbourne.
const NOW = new Date('2026-11-28T02:30:00Z');
const TODAY = '2026-11-28';
const say = (text: string, earlier: string[] = []) =>
  kb.contextFor([...earlier.map((t) => ({ role: 'user' as const, text: t })), { role: 'user', text }], { now: NOW });

describe('caller vocabulary', () => {
  it('maps the ways callers say things onto the same terms', () => {
    expect(tokenize('can my son go on the go carts')).toEqual(expect.arrayContaining(['child', 'kart']));
    expect(tokenize('how much is putt putt')).toEqual(['price', 'minigolf']);
    expect(tokenize('bucks night for 12')).toEqual(['bucks', '12']);
    expect(tokenize('Zero Latency virtual reality')).toEqual(['vr', 'vr']);
    expect(tokenize('super karts')).toEqual(['superkart', 'kart']);
    expect(tokenize("yeah thanks, that's all")).toEqual(['all']);
  });
});

describe('opening hours calendar', () => {
  const cal = kb.calendar;

  it('says times the way people do', () => {
    expect(spokenTime('10:00')).toBe('10am');
    expect(spokenTime('15:15')).toBe('3:15pm');
    expect(spokenTime('12:00')).toBe('12pm');
    expect(spokenTime('00:00')).toBe('midnight');
  });

  it('resolves the dates callers mention', () => {
    const r = (text: string) => cal.resolve(text, TODAY).dates;
    expect(r('are you open tonight')).toEqual([TODAY]);
    expect(r('what about tomorrow')).toEqual(['2026-11-29']);
    expect(r('open on Wednesday?')).toEqual(['2026-12-02']);
    expect(r('this weekend')).toEqual(['2026-11-28', '2026-11-29']);
    expect(r('next weekend')).toEqual(['2026-12-05', '2026-12-06']);
    expect(r('on boxing day')).toEqual(['2026-12-26']);
    expect(r('christmas eve')).toEqual(['2026-12-24']);
    expect(r('the 5th of December')).toEqual(['2026-12-05']);
    expect(r('December 31st')).toEqual(['2026-12-31']);
    expect(r('new years day')).toEqual(['2027-01-01']);
    expect(r("c'mon, from 7-9pm")).toEqual([]);
  });

  it('answers from the client calendar and admits when a date is not published', () => {
    expect(cal.line('2026-11-30', TODAY)).toBe('Monday 30 November: closed');
    expect(cal.line('2026-12-26', TODAY)).toBe('Saturday 26 December: 11am to 9pm (Boxing Day)');
    expect(cal.line('2026-11-27', TODAY)).toContain('Penrite and Rookie tracks open at 5pm');
    expect(cal.line('2027-01-01', TODAY)).toContain('no opening hours published yet');
    expect(cal.status(NOW)).toEqual({ open: true, text: 'Right now (1:30pm) the venue is open until 11pm.' });
    expect(cal.status(new Date('2026-11-27T13:30:00Z')).text).toContain('closed; it opens at 10am today');
    expect(kb.lookupHours('2027-03-01', NOW).status).toBe('unknown');
    expect(kb.lookupHours(undefined, NOW)).toMatchObject({ status: 'current', opens: '10:00', closes: '23:00', isOpenNow: true });
    expect(new HoursCalendar(kb.calendar.file).week(TODAY, 2)).toBe('- Saturday 28 November (today): 10am to 11pm\n- Sunday 29 November (tomorrow): 10am to 10pm');
  });
});

describe('knowledge notes', () => {
  it('gives the matching client answer, not a general one', () => {
    expect(say('how old do you have to be for the super karts')?.text).toMatch(/18.*learner's permit/);
    expect(say('how much is putt putt')?.text).toContain('$24');
    expect(say('can we get a bar tab for the bucks night')?.text).toMatch(/1\. \[Bucks parties\] Can we set up a bar tab\?/);
    expect(say('is it ok to do the VR if im pregnant')?.text).toContain('Can pregnant guests play VR?');
  });

  it('keeps follow-ups on topic', () => {
    expect(say('and for kids?', ['how much is mini golf for adults'])?.text).toContain('$19');
  });

  it('adds hours for the dates asked about, and menu items for food questions', () => {
    expect(say('are you open on boxing day')?.text).toContain('Saturday 26 December: 11am to 9pm (Boxing Day)');
    expect(say('what are your hours next weekend')?.text).toContain('Saturday 5 December: 10am to 11pm. Sunday 6 December: 10am to 11pm');
    const vegan = say('do you have vegan pizzas')!.text;
    expect(vegan).toContain('Margherita $20');
    expect(vegan).not.toContain('Hawaiian');
    expect(say('how much are the chicken nuggets')?.text).toContain('Chicken Nuggets $15');
    expect(say('any halal burgers?')?.text).toMatch(/Chicken Run \$21 \(Chicken[^)]*halal/);
  });

  it('stays quiet for small talk', () => {
    for (const line of ['yeah thanks mate', 'sorry can you repeat that', 'hang on a sec', 'my name is Priya']) expect(say(line)).toBeUndefined();
  });

  it('keeps each note small', () => {
    for (const q of ['what can you do there', 'tell me about the VR games', 'what food do you have']) {
      expect(say(q)?.text.length ?? 0).toBeLessThan(2400);
    }
  });
});

describe('retrieval accuracy on independently written caller questions', { timeout: 60_000 }, () => {
  const cases = loadEvalCases(KNOWLEDGE_DIR);
  const vectors = loadQueryVectors(KNOWLEDGE_DIR, cases);

  it('has the vectors for the eval lines (run npm run kb:eval if this fails)', () => {
    expect(vectors.filter(Boolean).length).toBe(cases.length);
    expect(kb.vectors?.size).toBeGreaterThan(4000);
  });

  it('shows the right answer for most questions with semantic + keyword search', () => {
    const r = evaluate(kb, cases, vectors);
    expect(r.mode).toBe('hybrid');
    expect(r.cases).toBeGreaterThan(800);
    expect(r.shown / r.cases).toBeGreaterThanOrEqual(0.84);
    expect(r.top3 / r.cases).toBeGreaterThanOrEqual(0.86);
    expect(r.negativesClean).toBe(r.negatives);
  });

  it('still works on keywords alone when the embeddings API is unavailable', () => {
    const r = evaluate(kb, cases);
    expect(r.mode).toBe('keyword');
    expect(r.top3 / r.cases).toBeGreaterThanOrEqual(0.62);
  });

  it('falls back to keywords when an embedding is too slow', async () => {
    const never = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    const slow = new Embedder({ apiKey: 'test', fetchFn: never });
    const t0 = Date.now();
    const note = await kb.contextForAsync([{ role: 'user', text: 'how much is putt putt' }], { now: NOW, embedder: slow, embedTimeoutMs: 50 });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(note).toMatchObject({ semantic: false });
    expect(note?.text).toContain('$24');
  });

  it('uses the semantic match when the embedding arrives', async () => {
    const i = cases.findIndex((c) => c.id !== 'NONE' && !c.context);
    const vector = vectors[i]!;
    const fake = (async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: Array.from(vector) }] }))) as unknown as typeof fetch;
    const note = await kb.contextForAsync([{ role: 'user', text: cases[i].query }], { now: NOW, embedder: new Embedder({ apiKey: 'test', fetchFn: fake }) });
    expect(note?.semantic).toBe(true);
  });
});

describe('cascade knowledge injection', () => {
  it('adds the note just before the latest caller message, on a copy', async () => {
    const ctx = llm.ChatContext.empty();
    ctx.addMessage({ role: 'system', content: 'instructions' });
    ctx.addMessage({ role: 'user', content: 'hi' });
    ctx.addMessage({ role: 'assistant', content: 'Hi there!' });
    ctx.addMessage({ role: 'user', content: 'how much is putt putt' });
    const seen: string[] = [];
    const out = await withKnowledge(ctx, (turns) => {
      seen.push(...turns.map((t) => `${t.role}:${t.text}`));
      return 'NOTE';
    });
    expect(seen).toEqual(['user:hi', 'assistant:Hi there!', 'user:how much is putt putt']);
    expect(out.items.map((i) => (i.type === 'message' ? `${i.role}:${i.textContent}` : i.type))).toEqual([
      'system:instructions',
      'user:hi',
      'assistant:Hi there!',
      'system:NOTE',
      'user:how much is putt putt',
    ]);
    expect(ctx.items).toHaveLength(4); // the session history is untouched
    expect(await withKnowledge(ctx, () => undefined)).toBe(ctx);
  });
});
