/**
 * Keeps the knowledge base in step with LeMans's Google Sheets.
 *
 * Downloads the chosen sheets, and only when their cell content changed: snapshots them, rebuilds
 * knowledge/compiled/ and returns what changed. If the download fails, or the new data does not
 * build (for example an hours tab with no readable days), the previous snapshot is restored and the
 * last good compiled files stay in place. The agent reloads the compiled files on its next call.
 */
import { cpSync, existsSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';

import { buildKnowledge, type BuildResult } from './build.js';
import {
  contentHash,
  downloadSheet,
  readManifest,
  readSources,
  writeManifest,
  writeSnapshot,
  type SourceKey,
} from './snapshot.js';
import { readXlsx } from './xlsx.js';

export interface SyncResult {
  changed: SourceKey[];
  build?: BuildResult;
}

export async function syncSources(
  knowledgeDir: string,
  keys: SourceKey[],
  options: { fetchFn?: typeof fetch; now?: Date; timezone?: string } = {},
): Promise<SyncResult> {
  const sources = readSources(knowledgeDir);
  const manifest = readManifest(knowledgeDir);
  const before = structuredClone(manifest);

  // Download everything first: a failure here changes nothing on disk.
  const downloads = await Promise.all(
    keys.map(async (key) => ({ key, sheets: readXlsx(await downloadSheet(sources[key].sheetId, options.fetchFn)) })),
  );
  const changed = downloads.filter(({ key, sheets }) => manifest.sources[key]?.sha256 !== contentHash(sheets));
  if (!changed.length) return { changed: [] };

  const backups: { dir: string; backup: string }[] = [];
  try {
    for (const { key, sheets } of changed) {
      const dir = path.join(knowledgeDir, 'source', key);
      const backup = path.join(knowledgeDir, 'source', `.${key}.backup`);
      rmSync(backup, { recursive: true, force: true });
      if (existsSync(dir)) {
        cpSync(dir, backup, { recursive: true });
        backups.push({ dir, backup });
      }
      manifest.sources[key] = writeSnapshot(knowledgeDir, key, sources[key].sheetId, sheets);
    }
    writeManifest(knowledgeDir, manifest);
    const build = buildKnowledge(knowledgeDir, { now: options.now, timezone: options.timezone });
    for (const b of backups) rmSync(b.backup, { recursive: true, force: true });
    return { changed: changed.map((c) => c.key), build };
  } catch (err) {
    // Put the previous snapshot back so the next build (and the agent) keep the last good data.
    for (const b of backups) {
      rmSync(b.dir, { recursive: true, force: true });
      renameSync(b.backup, b.dir);
    }
    writeManifest(knowledgeDir, before);
    throw err;
  }
}
