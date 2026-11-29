// Chloe's recorded opening line (assets/greeting-opening.wav). GPT-Live takes 3-6 s to connect and
// speak, so a phone call plays this the moment it starts; see Receptionist.greetWithClip.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { AudioFrame } from '@livekit/rtc-node';

import { ASSETS_DIR } from '../paths.js';

export const CLIP_SAMPLE_RATE = 24_000;
const FRAME_MS = 20;

/** What the recording says, written next to it by scripts/greeting-clip.ts. */
export interface ClipInfo {
  text: string;
  voice: string;
  model: string;
  ms: number;
}

export interface GreetingClip {
  text: string;
  samples: Int16Array;
  sampleRate: number;
  ms: number;
}

/** Drops the quiet lead-in and tail a TTS recording comes with, keeping a short natural pad. */
export function trimSilence(pcm: Int16Array, threshold = 500, padSamples = Math.round(CLIP_SAMPLE_RATE * 0.06)): Int16Array {
  let start = 0;
  while (start < pcm.length && Math.abs(pcm[start]) < threshold) start++;
  let end = pcm.length - 1;
  while (end > start && Math.abs(pcm[end]) < threshold) end--;
  if (start >= pcm.length) return pcm.slice(0, 0);
  return pcm.slice(Math.max(0, start - padSamples), Math.min(pcm.length, end + 1 + padSamples));
}

/** A 16-bit mono PCM WAV file. */
export function wavFromPcm(pcm: Int16Array, sampleRate: number): Buffer {
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** Reads a 16-bit mono PCM WAV file (the format wavFromPcm writes). */
export function pcmFromWav(file: Buffer): { samples: Int16Array; sampleRate: number } {
  if (file.toString('ascii', 0, 4) !== 'RIFF' || file.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
  let offset = 12;
  let sampleRate = 0;
  while (offset + 8 <= file.length) {
    const id = file.toString('ascii', offset, offset + 4);
    const size = file.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      const format = file.readUInt16LE(body);
      const channels = file.readUInt16LE(body + 2);
      const bits = file.readUInt16LE(body + 14);
      if (format !== 1 || channels !== 1 || bits !== 16) throw new Error('greeting clip must be 16-bit mono PCM');
      sampleRate = file.readUInt32LE(body + 4);
    } else if (id === 'data') {
      if (!sampleRate) throw new Error('WAV data before format');
      const data = Buffer.from(file.subarray(body, Math.min(body + size, file.length)));
      return { samples: new Int16Array(data.buffer, data.byteOffset, Math.floor(data.byteLength / 2)), sampleRate };
    }
    offset = body + size + (size % 2);
  }
  throw new Error('WAV file has no audio data');
}

/**
 * The recorded opening, only when it says exactly `expectedText` (so an edited greeting never plays
 * a stale recording). Undefined means: greet the old way, through the model.
 */
export function loadGreetingClip(expectedText: string, dir = ASSETS_DIR): GreetingClip | undefined {
  const wav = path.join(dir, 'greeting-opening.wav');
  const meta = path.join(dir, 'greeting-opening.json');
  if (!existsSync(wav) || !existsSync(meta)) return undefined;
  const info = JSON.parse(readFileSync(meta, 'utf8')) as ClipInfo;
  if (info.text !== expectedText) throw new Error(`greeting clip says "${info.text}", expected "${expectedText}"; run npm --prefix backend run greeting:clip`);
  const { samples, sampleRate } = pcmFromWav(readFileSync(wav));
  if (!samples.length) throw new Error('greeting clip is empty');
  return { text: info.text, samples, sampleRate, ms: Math.round((samples.length / sampleRate) * 1000) };
}

/** The clip as 20 ms audio frames, a fresh stream for each call. */
export function clipFrames(clip: GreetingClip): ReadableStream<AudioFrame> {
  const step = Math.round((clip.sampleRate * FRAME_MS) / 1000);
  let offset = 0;
  return new ReadableStream<AudioFrame>({
    pull(controller) {
      if (offset >= clip.samples.length) {
        controller.close();
        return;
      }
      const chunk = clip.samples.slice(offset, offset + step);
      offset += step;
      controller.enqueue(new AudioFrame(chunk, clip.sampleRate, 1, chunk.length));
    },
  });
}

/**
 * How long GPT-Live takes from a request to its first word (measured 1.1-1.3 s). The rest of the
 * greeting is requested this long before the clip ends, so it follows on with no gap.
 */
export const FOLLOW_UP_LEAD_MS = 1_200;

export interface ClipGreetingSteps {
  /** Plays the recording; resolves when it has finished. */
  playClip(): Promise<void>;
  /** Time left in the recording, in ms. */
  clipRemainingMs(): number;
  /** Resolves once the voice model can speak (callers should bound it with a timeout). */
  liveReady(): Promise<void>;
  /** Whether the caller has spoken at any point since the call started. */
  callerSpoke(): boolean;
  /** The call or agent has ended. */
  stopped(): boolean;
  /** Asks the voice model for the rest of the greeting now; resolves when it has been spoken. */
  sayFollowUp(): Promise<void>;
  wait(ms: number): Promise<void>;
}

export type ClipGreetingOutcome = 'followed_up' | 'caller_spoke' | 'stopped';

/**
 * The recorded opening plays while the voice model connects. The caller's audio meanwhile goes into
 * the model's queue, so whatever they say is answered once it is ready. If they have said nothing
 * by shortly before the clip ends, the model is asked for the rest of the greeting then, so its
 * first words land as the clip finishes, like one greeting.
 */
export async function runClipGreeting(steps: ClipGreetingSteps): Promise<ClipGreetingOutcome> {
  const clipDone = steps.playClip().catch(() => undefined);
  await steps.liveReady().catch(() => undefined);
  const untilRequest = steps.clipRemainingMs() - FOLLOW_UP_LEAD_MS;
  if (untilRequest > 0 && !steps.callerSpoke()) await steps.wait(untilRequest);
  if (steps.stopped()) return 'stopped';
  if (steps.callerSpoke()) {
    await clipDone;
    return steps.stopped() ? 'stopped' : 'caller_spoke';
  }
  await steps.sayFollowUp();
  await clipDone;
  return 'followed_up';
}

/** The GPT-Live session events this needs (typed loosely: the plugin's class is not exported here). */
export interface LiveSessionEvents {
  on(event: 'openai_server_event_received', listener: (event: { type?: string }) => void): unknown;
  off(event: 'openai_server_event_received', listener: (event: { type?: string }) => void): unknown;
}

/** Resolves when GPT-Live reports session.started (or already has), or after `timeoutMs`. */
export function waitForLiveStart(live: LiveSessionEvents, timeoutMs: number): Promise<void> {
  if ((live as { sessionStarted?: boolean }).sessionStarted === true) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      live.off('openai_server_event_received', onEvent);
      resolve();
    };
    const onEvent = (event: { type?: string }) => {
      if (event.type === 'session.started') done();
    };
    const timer = setTimeout(done, timeoutMs);
    live.on('openai_server_event_received', onEvent);
  });
}

/** How long GPT-Live gets to answer an early caller on its own before it is asked to. */
export const FIRST_ANSWER_WAIT_MS = 1_000;
const FIRST_ANSWER_ROUNDS = 4;

export interface FirstAnswerSteps {
  /** Resolves when the caller is not speaking (bounded by the caller of this function). */
  callerFinished(): Promise<void>;
  /**
   * Resolves after `ms`, or sooner when the model starts a reply or the caller starts speaking
   * again. True when the model has started a reply since the opening.
   */
  replyStarted(ms: number): Promise<boolean>;
  callerSpeaking(): boolean;
  stopped(): boolean;
  /** Asks the model to answer what the caller said. */
  askForAnswer(): void;
}

export type FirstAnswerOutcome = 'answered' | 'asked' | 'stopped';

/**
 * At the very start of a session GPT-Live may hear an early question without answering it (it
 * had no turn of its own yet). Once the caller finishes, give it a moment, then ask it to answer.
 */
export async function ensureFirstAnswer(steps: FirstAnswerSteps): Promise<FirstAnswerOutcome> {
  for (let round = 0; round < FIRST_ANSWER_ROUNDS; round++) {
    await steps.callerFinished();
    if (steps.stopped()) return 'stopped';
    if (await steps.replyStarted(FIRST_ANSWER_WAIT_MS)) return 'answered';
    if (steps.stopped()) return 'stopped';
    if (!steps.callerSpeaking()) break; // a real pause with no reply
  }
  if (steps.callerSpeaking()) await steps.callerFinished();
  if (steps.stopped()) return 'stopped';
  steps.askForAnswer();
  return 'asked';
}
