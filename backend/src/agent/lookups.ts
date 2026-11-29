// What Chloe is handed for each answer (knowledge notes, tool results, GPT-Live's back-office
// replies), as compact cards for the demo page and the call monitor.
import type { Hit, KnowledgeTrace } from '../knowledge/index.js';
import type { KnowledgeMatch, LookupEvent } from '../shared/events.js';

export type LookupDraft = Omit<LookupEvent, 'callId' | 'id' | 'ts'>;

/** Keeps one card well under LiveKit's reliable data packet limit (about 15 KB). */
export const LOOKUP_LIMITS = { text: 6000, answer: 700, question: 240, query: 400, hours: 800, menu: 1200, matches: 4 } as const;

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The best candidates of a search, each marked given (sent now), earlier (sent before) or unused. */
export function matchesFrom(hits: Hit[], given: readonly string[], earlier: ReadonlySet<string> = new Set()): KnowledgeMatch[] {
  const sent = new Set(given);
  const out: KnowledgeMatch[] = [];
  for (const h of hits) {
    const status = sent.has(h.entry.id) ? 'given' : earlier.has(h.entry.id) ? 'earlier' : 'unused';
    // Given answers always show; the next best candidates fill up to the limit.
    if (status !== 'given' && out.length >= LOOKUP_LIMITS.matches) continue;
    out.push({
      id: h.entry.id,
      topic: h.entry.topic,
      q: clip(h.entry.q, LOOKUP_LIMITS.question),
      a: clip(h.entry.a, LOOKUP_LIMITS.answer),
      score: Math.round(h.score * 100) / 100,
      status,
    });
  }
  return out;
}

/**
 * A knowledge note (or a search_knowledge result) as a card. `earlier` holds the answers already
 * given in this call; `text` is what Chloe received when it differs from the note itself.
 */
export function knowledgeLookup(trace: KnowledgeTrace, options: { sent: boolean; earlier?: ReadonlySet<string>; text?: string }): LookupDraft {
  const ctx = trace.context;
  const text = options.text ?? ctx?.text;
  return {
    kind: 'note',
    query: clip(trace.query, LOOKUP_LIMITS.query),
    mode: trace.semantic ? 'hybrid' : 'keyword',
    matches: matchesFrom(trace.hits, options.sent ? (ctx?.faqIds ?? []) : [], options.earlier),
    ...(ctx?.hoursText ? { hours: clip(ctx.hoursText, LOOKUP_LIMITS.hours) } : {}),
    ...(ctx?.menuText ? { menu: clip(ctx.menuText, LOOKUP_LIMITS.menu) } : {}),
    ...(text ? { text: clip(text, LOOKUP_LIMITS.text) } : {}),
    sent: options.sent,
    ms: trace.ms,
  };
}

/** Tool arguments as "key: value" pairs when they are a JSON object, otherwise the raw text. */
export function describeArgs(args: string): string {
  try {
    const parsed: unknown = JSON.parse(args);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const pairs = Object.entries(parsed as Record<string, unknown>)
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
      return clip(pairs.join(', '), LOOKUP_LIMITS.query);
    }
  } catch {
    // not JSON: show it as it came
  }
  return clip(args, LOOKUP_LIMITS.query);
}

/** Tool results arrive JSON-encoded ("\"Lead saved.\""): show a plain string as plain text. */
function plainOutput(output: string): string {
  try {
    const parsed: unknown = JSON.parse(output);
    if (typeof parsed === 'string') return parsed;
  } catch {
    // not JSON: already plain
  }
  return output;
}

/** A tool call and what it returned to the model. */
export function toolLookup(name: string, args: string, output?: string, isError = false): LookupDraft {
  const text = output ? `${isError ? 'Error: ' : ''}${plainOutput(output)}` : undefined;
  return { kind: 'tool', tool: name, query: describeArgs(args), ...(text ? { text: clip(text, LOOKUP_LIMITS.text) } : {}), sent: true };
}

/** The text of a GPT-Live back-office message item (Responses API output_text parts). */
export function backendMessageText(item: unknown): string | undefined {
  const content = (item as { content?: unknown } | null | undefined)?.content;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((part) => {
      const t = (part as { text?: unknown } | null)?.text;
      return typeof t === 'string' ? t : '';
    })
    .join('')
    .trim();
  return text ? clip(text, LOOKUP_LIMITS.text) : undefined;
}
