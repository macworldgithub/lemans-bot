/**
 * Semantic retrieval: every FAQ question and its caller phrasings are embedded once at build time
 * (OpenAI text-embedding-3-small, 256 dimensions, stored as int8 in knowledge/compiled/vectors.*).
 * At call time only the caller's line is embedded (one ~150 ms request, cached, with a timeout);
 * the search itself runs locally in a few milliseconds. It catches what keywords cannot:
 * "I've got a bun in the oven" → pregnancy, "my dad's in a chair" → wheelchair access.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import type { FaqEntry } from './schema.js';

export const EMBEDDING = { model: 'text-embedding-3-small', dims: 256 } as const;

const indexSchema = z.object({
  model: z.string(),
  dims: z.number().int().positive(),
  items: z.array(z.object({ key: z.string(), entry: z.string() })),
});
export type VectorIndex = z.infer<typeof indexSchema>;

/** The texts embedded for an entry: its question and each caller phrasing, with the topic. */
export function entryTexts(entry: FaqEntry): string[] {
  return [entry.q, ...entry.alt].map((t) => `${entry.topic}: ${t}`);
}

export function textKey(text: string, model: string = EMBEDDING.model, dims: number = EMBEDDING.dims): string {
  return createHash('sha256').update(`${model}|${dims}|${text}`).digest('hex').slice(0, 20);
}

function normalize(v: ArrayLike<number>): Float32Array {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  const inv = n > 0 ? 1 / Math.sqrt(n) : 0;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] * inv;
  return out;
}

export class VectorStore {
  private readonly owners: string[];
  private readonly data: Int8Array;
  private readonly scales: Float32Array;
  readonly entryIds: Set<string>;

  constructor(
    readonly index: VectorIndex,
    binary: Buffer,
  ) {
    const n = index.items.length;
    const expected = n * index.dims + n * 4;
    if (binary.length !== expected) throw new Error(`vectors.bin has ${binary.length} bytes, expected ${expected}`);
    this.data = new Int8Array(binary.buffer, binary.byteOffset, n * index.dims);
    this.scales = new Float32Array(binary.buffer.slice(binary.byteOffset + n * index.dims, binary.byteOffset + expected));
    this.owners = index.items.map((i) => i.entry);
    this.entryIds = new Set(this.owners);
  }

  static load(compiledDir: string): VectorStore | undefined {
    const jsonFile = path.join(compiledDir, 'vectors.json');
    const binFile = path.join(compiledDir, 'vectors.bin');
    if (!existsSync(jsonFile) || !existsSync(binFile)) return undefined;
    return new VectorStore(indexSchema.parse(JSON.parse(readFileSync(jsonFile, 'utf8'))), readFileSync(binFile));
  }

  get size(): number {
    return this.owners.length;
  }

  /** Best cosine similarity per entry for a (unit-length) query vector. */
  scores(query: Float32Array): Map<string, number> {
    const dims = this.index.dims;
    const best = new Map<string, number>();
    for (let i = 0, off = 0; i < this.owners.length; i++, off += dims) {
      let dot = 0;
      for (let d = 0; d < dims; d++) dot += this.data[off + d] * query[d];
      const sim = dot * this.scales[i];
      const id = this.owners[i];
      if (sim > (best.get(id) ?? -1)) best.set(id, sim);
    }
    return best;
  }
}

/** Writes vectors.json / vectors.bin (int8 per vector with a float scale). */
export function writeVectors(compiledDir: string, items: { key: string; entry: string; vector: Float32Array }[], dims: number, model: string) {
  const n = items.length;
  const buf = Buffer.alloc(n * dims + n * 4);
  const scales = new Float32Array(n);
  items.forEach((item, i) => {
    let max = 0;
    for (let d = 0; d < dims; d++) max = Math.max(max, Math.abs(item.vector[d]));
    const scale = max / 127 || 1;
    scales[i] = scale;
    for (let d = 0; d < dims; d++) buf.writeInt8(Math.round(item.vector[d] / scale), i * dims + d);
  });
  Buffer.from(scales.buffer).copy(buf, n * dims);
  const index: VectorIndex = { model, dims, items: items.map(({ key, entry }) => ({ key, entry })) };
  for (const [name, content] of [
    ['vectors.bin', buf],
    ['vectors.json', JSON.stringify(index) + '\n'],
  ] as const) {
    const file = path.join(compiledDir, name);
    writeFileSync(`${file}.tmp`, content);
    renameSync(`${file}.tmp`, file);
  }
}

/** Reads every stored vector back (dequantised), keyed by text key: lets a rebuild reuse them. */
export function readStoredVectors(compiledDir: string): Map<string, Float32Array> {
  const out = new Map<string, Float32Array>();
  const jsonFile = path.join(compiledDir, 'vectors.json');
  const binFile = path.join(compiledDir, 'vectors.bin');
  if (!existsSync(jsonFile) || !existsSync(binFile)) return out;
  const index = indexSchema.parse(JSON.parse(readFileSync(jsonFile, 'utf8')));
  const bin = readFileSync(binFile);
  const n = index.items.length;
  const scales = new Float32Array(bin.buffer.slice(bin.byteOffset + n * index.dims, bin.byteOffset + n * index.dims + n * 4));
  index.items.forEach((item, i) => {
    const v = new Float32Array(index.dims);
    for (let d = 0; d < index.dims; d++) v[d] = bin.readInt8(i * index.dims + d) * scales[i];
    out.set(item.key, normalize(v));
  });
  return out;
}

interface EmbedderOptions {
  apiKey?: string;
  model?: string;
  dims?: number;
  /** Per query; on timeout the caller falls back to keyword search for that turn. */
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

/** Calls the embeddings API with a small cache, so repeated and prefetched lines cost nothing. */
export class Embedder {
  readonly model: string;
  readonly dims: number;
  private readonly cache = new Map<string, Promise<Float32Array | undefined>>();
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: EmbedderOptions) {
    this.model = options.model ?? EMBEDDING.model;
    this.dims = options.dims ?? EMBEDDING.dims;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  get available(): boolean {
    return Boolean(this.options.apiKey);
  }

  private async request(input: string[], timeoutMs: number): Promise<Float32Array[]> {
    const res = await this.fetchFn('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: { authorization: `Bearer ${this.options.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: this.model, input, dimensions: this.dims }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`embeddings HTTP ${res.status}`);
    const body = (await res.json()) as { data: { index: number; embedding: number[] }[] };
    return body.data.sort((a, b) => a.index - b.index).map((d) => normalize(d.embedding));
  }

  /** Starts (or reuses) the request for a line without waiting for it. */
  prefetch(text: string): Promise<Float32Array | undefined> {
    const key = text.trim().toLowerCase();
    let pending = this.cache.get(key);
    if (!pending) {
      pending = this.available
        ? this.request([text.trim()], 4000).then((v) => v[0], () => undefined)
        : Promise.resolve(undefined);
      this.cache.set(key, pending);
      if (this.cache.size > 300) this.cache.delete(this.cache.keys().next().value!);
      // A failed request should not be cached forever.
      void pending.then((v) => {
        if (!v) this.cache.delete(key);
      });
    }
    return pending;
  }

  /** The line's vector, or undefined if it does not arrive within the timeout. */
  async embed(text: string, timeoutMs = this.options.timeoutMs ?? 700): Promise<Float32Array | undefined> {
    if (!this.available || !text.trim()) return undefined;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    });
    try {
      return await Promise.race([this.prefetch(text), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Embeds many texts in batches (build time and evaluation). */
  async embedMany(texts: string[], batchSize = 500): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += batchSize) out.push(...(await this.request(texts.slice(i, i + batchSize), 120_000)));
    return out;
  }
}

/** Embeds the questions and phrasings that have no stored vector yet; keeps the rest. */
export async function updateVectors(compiledDir: string, entries: FaqEntry[], embedder: Embedder): Promise<{ added: number; total: number }> {
  const stored = readStoredVectors(compiledDir);
  const wanted = entries.flatMap((e) => entryTexts(e).map((text) => ({ text, entry: e.id, key: textKey(text, embedder.model, embedder.dims) })));
  const missing = [...new Map(wanted.filter((w) => !stored.has(w.key)).map((w) => [w.key, w])).values()];
  if (missing.length) {
    const vectors = await embedder.embedMany(missing.map((m) => m.text));
    missing.forEach((m, i) => stored.set(m.key, vectors[i]));
  }
  writeVectors(
    compiledDir,
    wanted.map((w) => ({ key: w.key, entry: w.entry, vector: stored.get(w.key)! })),
    embedder.dims,
    embedder.model,
  );
  return { added: missing.length, total: wanted.length };
}
