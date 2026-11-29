// Records Chloe's opening line once, so a phone call can hear it the moment it connects while
// GPT-Live is still starting up. Re-run after changing GREETING_OPENING or the GPT-Live voice:
//   npm --prefix backend run greeting:clip
// Writes assets/greeting-opening.wav (24 kHz mono 16-bit) and greeting-opening.json (what it says).
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import dotenv from 'dotenv';

import { GREETING_OPENING } from '../src/agent/prompt.js';
import { CLIP_SAMPLE_RATE, trimSilence, wavFromPcm, type ClipInfo } from '../src/agent/greeting-clip.js';
import { ASSETS_DIR, REPO_ROOT } from '../src/paths.js';

dotenv.config({ path: path.join(REPO_ROOT, '.env'), quiet: true });

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error('OPENAI_API_KEY is not set');
const voice = process.env.GPT_LIVE_VOICE || 'marin';
const model = process.env.GREETING_TTS_MODEL || 'gpt-4o-mini-tts';

const res = await fetch('https://api.openai.com/v1/audio/speech', {
  method: 'POST',
  headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
  body: JSON.stringify({
    model,
    voice,
    input: GREETING_OPENING,
    instructions: 'A warm, friendly receptionist answering the phone. Natural and upbeat, at a brisk conversational pace with no long pauses.',
    response_format: 'pcm', // 24 kHz, 16-bit, mono, little-endian
  }),
});
if (!res.ok) throw new Error(`OpenAI speech request failed: ${res.status} ${await res.text()}`);

const raw = Buffer.from(await res.arrayBuffer());
const pcm = trimSilence(new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2));
mkdirSync(ASSETS_DIR, { recursive: true });
writeFileSync(path.join(ASSETS_DIR, 'greeting-opening.wav'), wavFromPcm(pcm, CLIP_SAMPLE_RATE));
const info: ClipInfo = { text: GREETING_OPENING, voice, model, ms: Math.round((pcm.length / CLIP_SAMPLE_RATE) * 1000) };
writeFileSync(path.join(ASSETS_DIR, 'greeting-opening.json'), `${JSON.stringify(info, null, 2)}\n`);
console.log(`Saved ${info.ms} ms of "${info.text}" (voice ${voice}, ${model}) to ${ASSETS_DIR}`);
