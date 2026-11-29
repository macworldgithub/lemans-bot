import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { describe, expect, it } from 'vitest';

import {
  clipFrames,
  CLIP_SAMPLE_RATE,
  ensureFirstAnswer,
  FIRST_ANSWER_WAIT_MS,
  FOLLOW_UP_LEAD_MS,
  loadGreetingClip,
  pcmFromWav,
  runClipGreeting,
  trimSilence,
  waitForLiveStart,
  wavFromPcm,
  type ClipGreetingSteps,
  type FirstAnswerSteps,
  type LiveSessionEvents,
} from '../src/agent/greeting-clip.js';
import { buildLiveInstructions, GREETING, GREETING_FOLLOW_UP, GREETING_OPENING } from '../src/agent/prompt.js';

/** Steps that record what happened, on a fake clock; the caller "speaks" at the moment named. */
function steps(options: { spokeAt?: 'start' | 'before-request' | 'never'; stopped?: boolean; readyAtMs?: number } = {}) {
  const log: string[] = [];
  const CLIP_MS = 3700;
  let spoke = options.spokeAt === 'start';
  let clock = 0;
  let clipEnd: () => void = () => undefined;
  const s: ClipGreetingSteps = {
    playClip: () => {
      log.push('clip');
      return new Promise<void>((resolve) => (clipEnd = resolve));
    },
    clipRemainingMs: () => CLIP_MS - clock,
    liveReady: async () => {
      clock = options.readyAtMs ?? 1000;
      log.push(`ready ${clock}`);
    },
    callerSpoke: () => spoke,
    stopped: () => options.stopped ?? false,
    sayFollowUp: async () => {
      log.push(`follow-up at ${clock}`);
      clipEnd(); // the clip finishes while the follow-up is on its way
    },
    wait: async (ms) => {
      clock += ms;
      log.push(`wait ${ms}`);
      if (options.spokeAt === 'before-request') spoke = true;
      if (clock >= CLIP_MS) clipEnd();
    },
  };
  return { s, log, end: () => clipEnd() };
}

describe('recorded opening', () => {
  it('asks for the rest of the greeting just before the clip ends when the caller stays silent', async () => {
    const { s, log } = steps({ spokeAt: 'never', readyAtMs: 1000 });
    expect(await runClipGreeting(s)).toBe('followed_up');
    expect(log).toEqual(['clip', 'ready 1000', `wait ${3700 - 1000 - FOLLOW_UP_LEAD_MS}`, `follow-up at ${3700 - FOLLOW_UP_LEAD_MS}`]);
  });

  it('asks at once when the model is ready late', async () => {
    const { s, log } = steps({ spokeAt: 'never', readyAtMs: 3300 });
    expect(await runClipGreeting(s)).toBe('followed_up');
    expect(log).toEqual(['clip', 'ready 3300', 'follow-up at 3300']);
  });

  it('leaves an early question for the model to answer, with no rest of the greeting', async () => {
    for (const spokeAt of ['start', 'before-request'] as const) {
      const { s, log, end } = steps({ spokeAt });
      const run = runClipGreeting(s);
      setTimeout(end, 0);
      expect(await run).toBe('caller_spoke');
      expect(log.some((l) => l.startsWith('follow-up'))).toBe(false);
    }
  });

  it('says nothing more once the call has ended', async () => {
    const { s, log, end } = steps({ stopped: true, readyAtMs: 3700 });
    setTimeout(end, 0);
    expect(await runClipGreeting(s)).toBe('stopped');
    expect(log.some((l) => l.startsWith('follow-up'))).toBe(false);
  });

  it('still carries on when the clip or the model start fails', async () => {
    const { s, log } = steps({ spokeAt: 'never' });
    s.playClip = async () => {
      throw new Error('audio output gone');
    };
    s.liveReady = async () => {
      throw new Error('timeout');
    };
    expect(await runClipGreeting(s)).toBe('followed_up');
    expect(log.some((l) => l.startsWith('follow-up'))).toBe(true);
  });

  it('waits for GPT-Live to report session.started, or gives up after the timeout', async () => {
    const live = new EventEmitter() as EventEmitter & LiveSessionEvents;
    let ready = false;
    const waiting = waitForLiveStart(live, 5_000).then(() => (ready = true));
    live.emit('openai_server_event_received', { type: 'session.updated' });
    await Promise.resolve();
    expect(ready).toBe(false);
    live.emit('openai_server_event_received', { type: 'session.started' });
    await waiting;
    expect(live.listenerCount('openai_server_event_received')).toBe(0);

    const started = Object.assign(new EventEmitter(), { sessionStarted: true }) as EventEmitter & LiveSessionEvents;
    await waitForLiveStart(started, 5_000); // already started: resolves at once
    const silent = new EventEmitter() as EventEmitter & LiveSessionEvents;
    await waitForLiveStart(silent, 10); // never starts: the timeout lets the greeting go on
    expect(silent.listenerCount('openai_server_event_received')).toBe(0);
  });
});

describe('answering an early caller', () => {
  /** `script` lists, per round, whether the model replied and whether the caller started again. */
  function answerSteps(script: { replied: boolean; speakingAfter: boolean }[], stopped = false) {
    const log: string[] = [];
    let round = -1;
    let speaking = false;
    const s: FirstAnswerSteps = {
      callerFinished: async () => {
        log.push('finished');
        speaking = false;
      },
      replyStarted: async (ms) => {
        round++;
        log.push(`wait ${ms}`);
        const step = script[Math.min(round, script.length - 1)];
        speaking = step.speakingAfter;
        return step.replied;
      },
      callerSpeaking: () => speaking,
      stopped: () => stopped,
      askForAnswer: () => void log.push('ask'),
    };
    return { s, log };
  }

  it('leaves it to the model when it answers by itself', async () => {
    const { s, log } = answerSteps([{ replied: true, speakingAfter: false }]);
    expect(await ensureFirstAnswer(s)).toBe('answered');
    expect(log).not.toContain('ask');
  });

  it('asks the model to answer after a real pause with no reply', async () => {
    const { s, log } = answerSteps([{ replied: false, speakingAfter: false }]);
    expect(await ensureFirstAnswer(s)).toBe('asked');
    expect(log).toEqual(['finished', `wait ${FIRST_ANSWER_WAIT_MS}`, 'ask']);
  });

  it('waits again while the caller is still going, and never asks over them', async () => {
    const { s, log } = answerSteps([
      { replied: false, speakingAfter: true },
      { replied: false, speakingAfter: false },
    ]);
    expect(await ensureFirstAnswer(s)).toBe('asked');
    expect(log).toEqual(['finished', `wait ${FIRST_ANSWER_WAIT_MS}`, 'finished', `wait ${FIRST_ANSWER_WAIT_MS}`, 'ask']);

    const chatty = answerSteps([{ replied: false, speakingAfter: true }]);
    expect(await ensureFirstAnswer(chatty.s)).toBe('asked');
    expect(chatty.log.at(-2)).toBe('finished'); // waited for them to stop before asking
  });

  it('does nothing once the call has ended', async () => {
    const { s, log } = answerSteps([{ replied: false, speakingAfter: false }], true);
    expect(await ensureFirstAnswer(s)).toBe('stopped');
    expect(log).not.toContain('ask');
  });
});

describe('greeting clip file', () => {
  const tone = (n: number) => Int16Array.from({ length: n }, (_, i) => Math.round(8000 * Math.sin(i / 5)));

  it('trims the quiet lead-in and tail, keeping a short pad', () => {
    const pcm = new Int16Array(24_000 + 2400);
    pcm.set(tone(2400), 12_000);
    const trimmed = trimSilence(pcm, 500, 100);
    expect(trimmed.length).toBeLessThan(2400 + 2 * 100 + 1);
    expect(trimmed.length).toBeGreaterThan(2000);
    expect(trimSilence(new Int16Array(100)).length).toBe(0);
  });

  it('round-trips through WAV and plays as 20 ms frames', async () => {
    const pcm = tone(CLIP_SAMPLE_RATE / 10 + 7); // 100 ms and a bit
    const back = pcmFromWav(wavFromPcm(pcm, CLIP_SAMPLE_RATE));
    expect(back.sampleRate).toBe(CLIP_SAMPLE_RATE);
    expect(Array.from(back.samples)).toEqual(Array.from(pcm));

    const frames = [];
    const reader = clipFrames({ text: 'x', samples: pcm, sampleRate: CLIP_SAMPLE_RATE, ms: 100 }).getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) frames.push(r.value);
    expect(frames).toHaveLength(6);
    expect(frames[0].samplesPerChannel).toBe(480);
    expect(frames.reduce((sum, f) => sum + f.samplesPerChannel, 0)).toBe(pcm.length);
  });

  it('only uses a recording of the current opening line', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'clip-'));
    expect(loadGreetingClip(GREETING_OPENING, dir)).toBeUndefined();
    writeFileSync(path.join(dir, 'greeting-opening.wav'), wavFromPcm(tone(2400), CLIP_SAMPLE_RATE));
    writeFileSync(path.join(dir, 'greeting-opening.json'), JSON.stringify({ text: 'Hello there.', voice: 'marin', model: 'm', ms: 100 }));
    expect(() => loadGreetingClip(GREETING_OPENING, dir)).toThrow(/greeting:clip/);
    writeFileSync(path.join(dir, 'greeting-opening.json'), JSON.stringify({ text: GREETING_OPENING, voice: 'marin', model: 'm', ms: 100 }));
    expect(loadGreetingClip(GREETING_OPENING, dir)?.ms).toBe(100);
  });

  it('ships a recording of the current opening line', () => {
    const clip = loadGreetingClip(GREETING_OPENING);
    expect(clip?.text).toBe(GREETING_OPENING);
    expect(clip!.ms).toBeGreaterThan(1000);
    expect(clip!.ms).toBeLessThan(5000);
  });
});

describe('live opening instructions', () => {
  const ctx = { source: 'phone' as const, now: new Date('2026-11-28T02:30:00Z'), timezone: 'Australia/Melbourne', venueOpen: true };

  it('keeps the spoken greeting when there is no recording', () => {
    const { voice } = buildLiveInstructions('facts', ctx);
    expect(voice).toContain(`Your first words on every call are exactly: "${GREETING}"`);
    expect(voice).not.toContain('{{opening}}');
  });

  it('tells the model the opening was played and when to finish it', () => {
    const { voice } = buildLiveInstructions('facts', ctx, { recordedOpening: true });
    expect(voice).toContain(`a recording of you saying: "${GREETING_OPENING}"`);
    expect(voice).toContain(`say exactly: "${GREETING_FOLLOW_UP}"`);
    expect(voice).not.toContain('Your first words on every call');
    expect(voice).not.toContain('{{opening}}');
  });
});
