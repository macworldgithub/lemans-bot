import { llm, log, voice } from '@livekit/agents';

import type { ConversationTurn, Embedder, KnowledgeBase, KnowledgeTrace } from '../knowledge/index.js';
import { GREETING } from './prompt.js';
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
 * none: text-only tests.
 */
const GREETING_ATTEMPTS = 2;

export type GreetingMode = 'say' | 'generate' | 'none';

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
    else if (this.greeting === 'generate') void this.greet().catch(() => {
      log().warn({ code: 'greeting_failed' }, 'Greeting could not be completed');
    });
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
  private async greet(): Promise<void> {
    const session = this.session;
    let conversationStarted = session.agentState === 'speaking' || session.userState === 'speaking' ||
      session.history.items.some(item => item.type === 'message' && (item.role === 'user' || item.role === 'assistant'));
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
        const speech = session.generateReply({ instructions: `Greet the caller once with: "${GREETING}" Do not repeat a greeting already spoken.` });
        try { await speech.waitForPlayout(); } catch { /* Check the handle's actual result below. */ }
        if (!speech.exception() || speech.interrupted) return;
      }
    } finally { cleanup(); }
  }
}
