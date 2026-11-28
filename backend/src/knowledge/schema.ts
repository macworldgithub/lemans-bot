/** Shapes of the compiled knowledge files (knowledge/compiled/*.json) and the curation file. */
import { z } from 'zod';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

export const faqStatus = z.enum(['client', 'edited', 'realigned', 'derived']);

export const faqEntrySchema = z.object({
  id: z.string().min(3),
  topic: z.string(),
  tab: z.string(),
  row: z.number().int().positive(),
  q: z.string().min(2),
  a: z.string().min(2),
  alt: z.array(z.string()),
  keywords: z.array(z.string()),
  status: faqStatus,
  /** Sheet cell(s) the answer came from, e.g. "Go Karting!B4". */
  ref: z.string(),
  /** The sheet's own text when Chloe's answer differs from it. */
  original: z.string().optional(),
  why: z.string().optional(),
});
export type FaqEntry = z.infer<typeof faqEntrySchema>;

export const excludedSchema = z.object({
  tab: z.string(),
  row: z.number().int().positive(),
  q: z.string(),
  kind: z.enum(['unanswered', 'hold', 'skip']),
  reason: z.string(),
  original: z.string().optional(),
});
export type ExcludedRow = z.infer<typeof excludedSchema>;

export const faqFileSchema = z.object({
  version: z.string(),
  builtAt: z.string(),
  source: z.object({ sheetId: z.string(), downloadedAt: z.string() }),
  entries: z.array(faqEntrySchema).min(1),
  excluded: z.array(excludedSchema),
});
export type FaqFile = z.infer<typeof faqFileSchema>;

export const menuItemSchema = z.object({
  id: z.string(),
  category: z.string(),
  name: z.string(),
  description: z.string().optional(),
  price: z.number().nonnegative(),
  dietary: z.array(z.string()),
  notes: z.array(z.string()),
});
export type MenuItem = z.infer<typeof menuItemSchema>;

export const menuFileSchema = z.object({
  version: z.string(),
  builtAt: z.string(),
  source: z.object({ sheetId: z.string(), downloadedAt: z.string() }),
  items: z.array(menuItemSchema).min(1),
  notes: z.array(z.object({ appliesTo: z.string(), item: z.string(), details: z.string() })),
});
export type MenuFile = z.infer<typeof menuFileSchema>;

export const hoursDaySchema = z
  .object({
    date: isoDate,
    closed: z.boolean(),
    opens: hhmm.optional(),
    closes: hhmm.optional(),
    closesNextDay: z.boolean().optional(),
    /** Public holiday or event name, e.g. "Christmas Day". */
    label: z.string().optional(),
    /** Public note for callers, e.g. "Penrite and Rookie tracks open at 5pm". */
    note: z.string().optional(),
  })
  .refine((d) => (d.closed ? !d.opens && !d.closes : Boolean(d.opens && d.closes)));
export type HoursDay = z.infer<typeof hoursDaySchema>;

export const hoursFileSchema = z.object({
  version: z.string(),
  builtAt: z.string(),
  source: z.object({ sheetId: z.string(), downloadedAt: z.string() }),
  timezone: z.string(),
  coverage: z.object({ start: isoDate, end: isoDate }),
  tabs: z.array(z.object({ name: z.string(), used: z.boolean(), reason: z.string() })),
  days: z.array(hoursDaySchema).min(1),
});
export type HoursFile = z.infer<typeof hoursFileSchema>;

export const coreFileSchema = z.object({
  version: z.string(),
  builtAt: z.string(),
  text: z.string().min(100),
  refs: z.array(z.object({ ref: z.string(), id: z.string().optional(), answerHash: z.string().optional() })),
});
export type CoreFile = z.infer<typeof coreFileSchema>;

// ── curation (knowledge/curation.json, edited by people) ──────────────────────

const column = z.string().regex(/^[A-Z]{1,2}$/);

export const tabConfigSchema = z.object({
  topic: z.string().optional(),
  skip: z.boolean().optional(),
  why: z.string().optional(),
  answerColumn: column.default('B'),
  /** Extra columns whose text continues the answer. */
  appendColumns: z.array(column).default([]),
  /** Columns that are not answers (staff names, review flags, older answers): reported, never spoken. */
  ignoredColumns: z.record(z.string(), z.string()).default({}),
  /** Rows whose answer sits a row below (or above) the question. */
  shift: z
    .array(
      z.object({
        fromRow: z.number().int().positive(),
        toRow: z.number().int().positive(),
        by: z.number().int(),
        guard: z.object({ cell: z.string().regex(/^[A-Z]{1,2}\d+$/), equals: z.string() }),
        why: z.string(),
      }),
    )
    .default([]),
});

export const curationSchema = z.object({
  tabs: z.record(z.string(), tabConfigSchema),
  fixes: z.array(
    z.object({
      tab: z.string(),
      q: z.string(),
      row: z.number().int().positive().optional(),
      /** The sheet answer must start with this (after cleanup) for the fix to apply. "" = must be empty. */
      expect: z.string(),
      kind: z.enum(['edited', 'derived', 'hold', 'skip']),
      answer: z.string().optional(),
      question: z.string().optional(),
      sources: z.array(z.string()).optional(),
      why: z.string(),
    }),
  ),
  conflicts: z.array(z.object({ topic: z.string(), detail: z.string(), handling: z.string() })).default([]),
  gaps: z.array(z.object({ topic: z.string(), detail: z.string() })).default([]),
});
export type Curation = z.infer<typeof curationSchema>;

export const expansionsSchema = z.record(
  z.string(),
  z.object({
    q: z.string(),
    alt: z.array(z.string()),
    keywords: z.array(z.string()),
    /** Phrasings that name concrete activities or situations ("go karts and laser tag at one party"). */
    concrete: z.array(z.string()).optional(),
  }),
);
export type Expansions = z.infer<typeof expansionsSchema>;
