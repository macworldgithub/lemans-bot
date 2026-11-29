import { llm, log, voice } from '@livekit/agents';

import type { ConversationTurn, Embedder, KnowledgeBase, KnowledgeTrace } from '../knowledge/index.js';
import {
  clipFrames,
  ensureFirstAnswer,
  runClipGreeting,
  waitForLiveStart,
  type GreetingClip,
  type LiveSessionEvents,
} from './greeting-clip.js';
import { GREETING, GREETING_FOLLOW_UP, GREETING_OPENING } from './prompt.js';
import type { CallState } from './state.js';

import {
  endCall,
  lookupHours,
  recordRequest,
  saveLead,
  searchKnowledge,
  transferCall,
  prepareLinkSms, confirmSmsReadback, cancelLinkSms, sendLinkSms,
  type CallUserData,
} from './tools.js';

/** Returns a note with Le Mans's answers for the caller's latest line, or undefined. */
export type KnowledgeProvider = (turns: ConversationTurn[]) => Promise<string | undefined> | string | undefined;

// Only the "no transfer" part: the callback steps (details, read-back, save) are in the instructions.
export const AFTER_HOURS_NOTE = 'Right now the venue is closed, so no one can take a transfer: do not offer to put the caller through.';

/**
 * The cascade pipeline's per-turn note: Le Mans's matching answers (hybrid search), hours and menu,
 * plus a reminder while the venue is closed (the note sits right next to the reply, so it wins over
 * "contact the team" in an answer).
 */
export function createKnowledgeProvider(
  kb: KnowledgeBase,
  options: {
    timezone: string;
    embedder?: Embedder;
    embedTimeoutMs?: number;
    clock?: () => Date;
    /** Told what each search found and the note it produced (for the demo page and the monitor). */
    onLookup?: (trace: KnowledgeTrace, note: string | undefined) => void;
  },
): KnowledgeProvider {
  const clock = options.clock ?? (() => new Date());
  return async (turns) => {
    const now = clock();
    const trace = await kb.traceAsync(turns, { now, timezone: options.timezone, embedder: options.embedder, embedTimeoutMs: options.embedTimeoutMs });
    const closed = !kb.calendar.status(now).open;
    const note = [trace.context?.text, closed ? AFTER_HOURS_NOTE : undefined].filter(Boolean).join('\n') || undefined;
    if (trace.query) options.onLookup?.(trace, note);
    return note;
  };
}

/**
 * Adds the knowledge note for the latest caller line as a system message just before that line.
 * Works on a copy, so the note is never stored in the history (it is looked up again each turn),
 * and the earlier prompt stays byte-identical for the provider's prompt cache.
 */
export async function withKnowledge(chatCtx: llm.ChatContext, knowledge: KnowledgeProvider): Promise<llm.ChatContext> {
  const items = chatCtx.items;
  let lastUser = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.type === 'message' && item.role === 'user') {
      lastUser = i;
      break;
    }
  }
  if (lastUser < 0) return chatCtx;
  const turns: ConversationTurn[] = [];
  for (const item of items.slice(0, lastUser + 1)) {
    if (item.type === 'message' && (item.role === 'user' || item.role === 'assistant') && item.textContent) {
      turns.push({ role: item.role, text: item.textContent });
    }
  }
  let note: string | undefined;
  try {
    note = await knowledge(turns);
  } catch (err) {
    log().warn({ err: String(err) }, 'knowledge lookup failed');
  }
  if (!note) return chatCtx;
  const copy = chatCtx.copy();
  copy.items.splice(lastUser, 0, llm.ChatMessage.create({ role: 'system', content: note }));
  return copy;
}

export function takeSmsConsent(state: CallState, run: voice.RunContext<CallUserData>) {
  const bound = state.smsToolTurns.get(run.functionCall.callId);
  state.smsToolTurns.delete(run.functionCall.callId);
  if (!bound || run.speechHandle.interrupted) return undefined;
  const sequence = state.committedCallerMessageIds.indexOf(bound.messageId) + 1;
  return sequence > 0 ? { messageId: bound.messageId, sequence, version: bound.version } : undefined;
}

/**
 * say: fixed greeting through TTS, starts instantly (no LLM round trip).
 * generate: speech-to-speech models have no separate TTS, so the model speaks it.
 * clip: GPT-Live plays the recorded opening at once, then the model carries on (greetWithClip).
 * none: text-only tests.
 */
const GREETING_ATTEMPTS = 2;
/** Longest wait for GPT-Live to start before the rest of the greeting is queued anyway. */
const LIVE_START_TIMEOUT_MS = 8_000;
/** Longest wait for the rest of the greeting to start once requested. */
const FOLLOW_UP_START_TIMEOUT_MS = 8_000;
const FOLLOW_UP_INSTRUCTION = `Continue your opening with exactly: "${GREETING_FOLLOW_UP}" The caller already heard "${GREETING_OPENING}", so do not greet them or introduce yourself again.`;

export type GreetingMode = 'say' | 'generate' | 'clip' | 'none';

export class Receptionist extends voice.Agent<CallUserData> {
  private greetingRequested = false;
  private greetingExited = false;
  private stopGreetingWatch?: () => void;

  constructor(
    instructions: string,
    private readonly greeting: GreetingMode = 'say',
    private readonly afterCallSms = false,
    /** Text pipelines (cascade) add Le Mans's matching answers to each turn; speech models use tools. */
    private readonly knowledge?: KnowledgeProvider,
    /** The recorded opening for greeting mode 'clip'. */
    private readonly clip?: GreetingClip,
  ) {
    super({
      instructions,
      tools: [
        recordRequest,
        searchKnowledge,
        lookupHours,
        saveLead,
        transferCall,
        endCall,
        ...(afterCallSms ? [prepareLinkSms, confirmSmsReadback, cancelLinkSms, sendLinkSms] : []),
      ],
    });
  }

  override async llmNode(...args: Parameters<voice.Agent<CallUserData>['llmNode']>): ReturnType<voice.Agent<CallUserData>['llmNode']> {
    // Capture the input of this generation, never the latest user message at tool execution.
    const state = this.session.userData.state;
    const message = [...args[0].items].reverse().find(item => item.type === 'message' && item.role === 'user');
    const version = state?.pendingDraft?.version;
    if (this.knowledge) args[0] = await withKnowledge(args[0], this.knowledge);
    const stream = await super.llmNode(...args);
    if (!stream || !this.afterCallSms || !state || !message || version === undefined) return stream;
    return stream.pipeThrough(new TransformStream({ transform(chunk, controller) {
      if (typeof chunk === 'object' && chunk && 'delta' in chunk) {
        for (const call of chunk.delta?.toolCalls ?? []) {
          if (call.name === 'schedule_link_sms') state.smsToolTurns.set(call.callId, { messageId: message.id, version });
        }
      }
      controller.enqueue(chunk);
    } }));
  }

  override async onEnter(): Promise<void> {
    if (this.greetingRequested) return;
    this.greetingRequested = true;
    if (this.greeting === 'say') this.session.say(GREETING);
    else if (this.greeting === 'clip' && this.clip) void this.greetWithClip(this.clip).catch(() => {
      log().warn({ code: 'greeting_failed' }, 'Greeting could not be completed');
    });
    else if (this.greeting === 'generate' || this.greeting === 'clip') void this.greet().catch(() => {
      log().warn({ code: 'greeting_failed' }, 'Greeting could not be completed');
    });
  }

  /**
   * The recorded opening plays the moment the call starts, while GPT-Live connects (3-6 s). The
   * caller's audio queues up for the model meanwhile, so an early question is answered once it is
   * ready. A caller who stays silent hears the rest of the greeting straight after the clip: it is
   * requested from GPT-Live directly (not through the session queue, which would wait for the clip
   * to finish) about a second before the clip ends.
   */
  private async greetWithClip(clip: GreetingClip): Promise<void> {
    const session = this.session;
    const live = this.duplexSession as unknown as LiveSessionEvents & { appendCommentary(text: string): void };
    const startedAt = Date.now();
    let clipStartedAt = startedAt;
    let callerSpoke = session.userState === 'speaking';
    let clipCreated = false;
    let followUpRequested = false;
    let spokeDuringFollowUp = false;
    let bindFollowUp: ((handle: voice.SpeechHandle | undefined) => void) | undefined;
    let replied = false; // a model reply other than the clip and the follow-up
    const wake = new Set<() => void>();
    const wakeAll = () => {
      for (const fn of [...wake]) fn();
    };
    const onUser = (event: voice.UserStateChangedEvent) => {
      if (event.newState === 'speaking') {
        callerSpoke = true;
        if (followUpRequested) spokeDuringFollowUp = true;
      }
      wakeAll();
    };
    const onSpeech = (event: voice.SpeechCreatedEvent) => {
      if (!clipCreated) return; // the clip itself
      if (bindFollowUp) bindFollowUp(event.speechHandle);
      else replied = true;
      wakeAll();
    };
    /** Resolves on the next caller or reply change, or after `ms`. */
    const nextChange = (ms: number) => new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        wake.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      wake.add(done);
    });
    // How long the websocket took to open, from GPT-Live's connection metric.
    let liveSocketMs: number | undefined;
    const onLiveMetrics = (metrics: { acquireTimeMs?: number }) => {
      if (metrics.acquireTimeMs !== undefined && liveSocketMs === undefined) liveSocketMs = Math.round(metrics.acquireTimeMs);
    };
    const liveMetrics = live as unknown as { on(e: 'metrics_collected', l: typeof onLiveMetrics): unknown; off(e: 'metrics_collected', l: typeof onLiveMetrics): unknown };
    liveMetrics.on('metrics_collected', onLiveMetrics);
    session.on(voice.AgentSessionEventTypes.UserStateChanged, onUser);
    session.on(voice.AgentSessionEventTypes.SpeechCreated, onSpeech);
    let liveReadyMs: number | undefined;
    let followUpRequestedMs: number | undefined;
    try {
      const outcome = await runClipGreeting({
        playClip: async () => {
          // Not interruptible: it is one short sentence, and the caller's words still reach the model.
          const speech = session.say(clip.text, { audio: clipFrames(clip), allowInterruptions: false });
          clipCreated = true;
          clipStartedAt = Date.now();
          await speech.waitForPlayout();
        },
        clipRemainingMs: () => clip.ms - (Date.now() - clipStartedAt),
        liveReady: async () => {
          await waitForLiveStart(live, LIVE_START_TIMEOUT_MS);
          liveReadyMs = Date.now() - startedAt;
        },
        callerSpoke: () => callerSpoke,
        stopped: () => this.greetingExited,
        sayFollowUp: async () => {
          const handle = new Promise<voice.SpeechHandle | undefined>((resolve) => {
            const timer = setTimeout(() => resolve(undefined), FOLLOW_UP_START_TIMEOUT_MS);
            bindFollowUp = (h) => {
              clearTimeout(timer);
              bindFollowUp = undefined;
              resolve(h);
            };
          });
          followUpRequested = true;
          followUpRequestedMs = Date.now() - startedAt;
          live.appendCommentary(`Immediately follow the instruction below. Do not wait for the caller to speak first. After that, pause and listen.

${FOLLOW_UP_INSTRUCTION}`);
          const speech = await handle;
          bindFollowUp = undefined;
          if (!speech) {
            log().warn({ timeoutMs: FOLLOW_UP_START_TIMEOUT_MS }, 'rest of the greeting did not start');
            return;
          }
          await speech.waitForPlayout().catch(() => undefined);
        },
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
      log().info({ outcome, clipMs: clip.ms, liveSocketMs, liveReadyMs, followUpRequestedMs }, 'opening played');
      // A caller who spoke before or during the greeting must not be left waiting for an answer.
      if (outcome === 'stopped' || (outcome === 'followed_up' && !spokeDuringFollowUp)) return;
      const answer = await ensureFirstAnswer({
        callerFinished: async () => {
          // Bounded: a caller talking on and on still gets an answer once they pause.
          const until = Date.now() + 20_000;
          while (session.userState === 'speaking' && !this.greetingExited && Date.now() < until) await nextChange(until - Date.now());
        },
        replyStarted: async (ms) => {
          if (!replied) await nextChange(ms);
          return replied;
        },
        callerSpeaking: () => session.userState === 'speaking',
        stopped: () => this.greetingExited,
        askForAnswer: () => {
          session.generateReply({
            instructions: 'Answer what the caller just said, directly and briefly. They already heard your greeting, so do not greet them or introduce yourself again.',
          });
        },
      });
      log().info({ answer }, 'early caller answered');
    } finally {
      bindFollowUp = undefined;
      liveMetrics.off('metrics_collected', onLiveMetrics);
      session.off(voice.AgentSessionEventTypes.UserStateChanged, onUser);
      session.off(voice.AgentSessionEventTypes.SpeechCreated, onSpeech);
    }
  }

  override async onExit(): Promise<void> {
    this.greetingExited = true;
    this.stopGreetingWatch?.();
  }

  /**
   * A full-duplex model may take several seconds to accept a greeting request.
   * Wait for that request to finish before considering a retry. Never queue a
   * second greeting once the caller or agent has started the conversation.
   */
  private async greet(
    instructions = `Greet the caller once with: "${GREETING}" Do not repeat a greeting already spoken.`,
    /** Carrying on after the recorded opening, which is already in the history. */
    continuing = false,
  ): Promise<void> {
    const session = this.session;
    let conversationStarted = session.userState === 'speaking' || (!continuing && (session.agentState === 'speaking' ||
      session.history.items.some(item => item.type === 'message' && (item.role === 'user' || item.role === 'assistant'))));
    const onUser = (event: voice.UserStateChangedEvent) => {
      if (event.newState === 'speaking') conversationStarted = true;
    };
    const onAgent = (event: voice.AgentStateChangedEvent) => {
      if (event.newState === 'speaking') conversationStarted = true;
    };
    const cleanup = () => {
      session.off(voice.AgentSessionEventTypes.UserStateChanged, onUser);
      session.off(voice.AgentSessionEventTypes.AgentStateChanged, onAgent);
      this.stopGreetingWatch = undefined;
    };
    this.stopGreetingWatch = cleanup;
    session.on(voice.AgentSessionEventTypes.UserStateChanged, onUser);
    session.on(voice.AgentSessionEventTypes.AgentStateChanged, onAgent);
    try {
      for (let attempt = 0; attempt < GREETING_ATTEMPTS; attempt++) {
        if (this.greetingExited || conversationStarted) return;
        const speech = session.generateReply({ instructions });
        try { await speech.waitForPlayout(); } catch { /* Check the handle's actual result below. */ }
        if (!speech.exception() || speech.interrupted) return;
      }
    } finally { cleanup(); }
  }
}
