// Imported first by worker.ts, so it runs before anything else in the agent and every call process
// (spawned later) inherits it.
//
// Node runs DNS lookups, file I/O and some crypto on a pool of 4 threads by default. At call start
// that pool is busy, and GPT-Live's websocket queued behind it: on 2026-11-29 it took up to 8.6 s
// to open in half the local test calls (0.3-0.9 s when opened on its own), delaying Chloe's
// first words. With 16 threads it opened in 0.4-1.0 s in 10 of 10 calls.
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '16';

export const THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE;
