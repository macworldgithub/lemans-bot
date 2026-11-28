import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { syncSources } from '../src/knowledge/sync.js';
import { KNOWLEDGE_DIR } from '../src/paths.js';

const dir = mkdtempSync(path.join(tmpdir(), 'kb-sync-'));
cpSync(KNOWLEDGE_DIR, dir, { recursive: true });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// The fixture workbook has a "2026" tab with two days (1 January 12pm-7:30pm, 25 December closed).
const workbook = readFileSync(path.join(import.meta.dirname, 'fixtures', 'tiny.xlsx'));
const serve = (body: Buffer | null, status = 200) =>
  (async () => new Response(body ? new Uint8Array(body) : 'error', { status })) as unknown as typeof fetch;
const now = new Date('2026-06-01T00:00:00Z');
const compiled = (name: string) => JSON.parse(readFileSync(path.join(dir, 'compiled', name), 'utf8'));

describe('sheet sync', () => {
  it('rebuilds when a sheet changed and leaves everything alone when it did not', async () => {
    const first = await syncSources(dir, ['hours'], { fetchFn: serve(workbook), now });
    expect(first.changed).toEqual(['hours']);
    expect(compiled('hours.json').days).toEqual([
      { date: '2026-01-01', closed: false, opens: '12:00', closes: '19:30' },
      { date: '2026-12-25', closed: true },
    ]);
    const builtAt = compiled('faq.json').builtAt;

    const again = await syncSources(dir, ['hours'], { fetchFn: serve(workbook), now });
    expect(again).toEqual({ changed: [] });
    expect(compiled('faq.json').builtAt).toBe(builtAt);
  });

  it('keeps the last good data when the download fails', async () => {
    await expect(syncSources(dir, ['hours'], { fetchFn: serve(null, 500), now })).rejects.toThrow(/HTTP 500/);
    expect(compiled('hours.json').days).toHaveLength(2);
  });

  it('restores the previous snapshot when new data does not build', async () => {
    const menuBefore = compiled('menu.json');
    // The fixture has no price column, so as a "menu" it has no items and the build refuses it.
    await expect(syncSources(dir, ['menu'], { fetchFn: serve(workbook), now })).rejects.toThrow();
    expect(compiled('menu.json')).toEqual(menuBefore);
    expect(existsSync(path.join(dir, 'source', 'menu', 'food-items.csv'))).toBe(true);
    expect(existsSync(path.join(dir, 'source', '.menu.backup'))).toBe(false);
    // The restored snapshot still builds.
    expect((await syncSources(dir, ['hours'], { fetchFn: serve(workbook), now })).changed).toEqual([]);
  });
});
