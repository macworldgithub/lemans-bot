// Must stay the first import: it sizes Node's thread pool before anything uses it.
import { THREADPOOL_SIZE } from './threadpool.js';

import { fileURLToPath } from 'node:url';

import { cli, defineAgent, log, ServerOptions, voice, type JobContext, type JobProcess, type llm, type VAD } from '@livekit/agents';
import type * as openai from '@livekit/agents-plugin-openai';
import * as silero from '@livekit/agents-plugin-silero';
import { ParticipantKind, type RemoteParticipant } from '@livekit/rtc-node';
import { RoomServiceClient, SipClient } from 'livekit-server-sdk';

import { config } from '../config.js';
import { Embedder, KnowledgeBase, type ConversationTurn } from '../knowledge/index.js';
import { hoursQueryResultSchema } from '../hours/schema.js';
import { readMessageResult } from '../messaging/schema.js';
import { NOTICE_TOPIC, type CallSource, type LookupEvent, type TranscriptEvent } from '../shared/events.js';
import { createClosingJudge } from './closing.js';
import { backendMessageText, knowledgeLookup, toolLookup, type LookupDraft } from './lookups.js';
import { buildSessionOptions } from './pipeline.js';
import { loadGreetingClip, type GreetingClip } from './greeting-clip.js';
import { buildInstructions, buildLiveInstructions, GREETING_OPENING } from './prompt.js';
import { createKnowledgeProvider, Receptionist, takeSmsConsent } from './receptionist.js';
import { promisedDepartment, promisesTransfer, transferReason } from './transfer-promise.js';
import { EventReporter } from './reporter.js';
import { bindResponseGuard, ResponseGuard } from './response-guard.js';
import { aiMayCloseRoom, createCallState, recordCallerTurn, setCallOwnership } from './state.js';
import { resolveTransferTarget, toTelUri } from './transfer.js';
import { performTransfer, type CallServices, type CallUserData } from './tools.js';

/** A slow answer is not evidence that information is unknown. */
const WAITING_TEXT = 'One moment while I check that.';

const httpUrl = config.LIVEKIT_URL.replace(/^ws/, 'http');
const rooms = new RoomServiceClient(httpUrl, config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET);
const sip = new SipClient(httpUrl, config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET);

/** Rejects if `promise` takes longer than `ms`, so a stuck job fails fast instead of lingering. */
function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function callerInfo(p: RemoteParticipant): { source: CallSource; callerNumber?: string } {
  if (p.kind === ParticipantKind.SIP) {
    return { source: 'phone', callerNumber: p.attributes['sip.phoneNumber'] || undefined };
  }
  return { source: 'web' };
}

/** Fields of a GPT-Live backend output item worth logging (never its text). */
interface BackendItem {
  type?: string;
  name?: string;
}

const callIsOver = createClosingJudge(config.OPENAI_API_KEY, config.OPENAI_LLM_MODEL);

// One per process, so caller lines already embedded (and their cache) carry across calls.
const embedder = new Embedder({ apiKey: config.OPENAI_API_KEY });
/** On the cascade's reply path a slow embedding falls back to keyword search after this long. */
const EMBED_TIMEOUT_REPLY_MS = 450;
/** GPT-Live notes are built while the caller is still talking, so they can wait a little longer. */
const EMBED_TIMEOUT_NOTE_MS = 1200;
/** GPT-Live: after Chloe commits to a transfer, how long the back office has to call transfer_call. */
const TRANSFER_PROMISE_GRACE_MS = 3_000;
/** A transfer_call this long before she started speaking counts too (she may delegate first). */
const TRANSFER_PROMISE_LOOKBACK_MS = 3_000;
/** While the back office is still busy, keep waiting until it has been quiet this long... */
const BACKEND_QUIET_MS = 2_500;
/** ...but never longer than this after her reply. */
const TRANSFER_PROMISE_MAX_WAIT_MS = 12_000;
const AFTER_HOURS_TRANSFER =
  'The venue is closed right now, so no one can take a transfer. Apologise and offer to take their name and phone number for a callback.';

export default defineAgent({
  // Only GPT-Live needs a VAD in the session (for barge-in); load it once per process.
  prewarm: async (proc: JobProcess) => {
    if (config.AGENT_PIPELINE === 'live') {
      proc.userData.vad = await silero.VAD.load();
      // A missing or stale recording only means GPT-Live speaks the whole greeting itself.
      try {
        proc.userData.greetingClip = loadGreetingClip(GREETING_OPENING);
        if (!proc.userData.greetingClip) log().warn('no recorded greeting (assets/greeting-opening.wav); GPT-Live will say it');
      } catch (err) {
        log().warn({ err: (err as Error).message }, 'recorded greeting unusable; GPT-Live will say it');
      }
    }
  },
  entry: async (ctx: JobContext) => {
    const logger = log().child({ room: ctx.room.name });
    const reporter = new EventReporter(config.API_URL, config.INTERNAL_API_SECRET);
    // Checked per call (reloaded only when knowledge/compiled/ changed), so a kb:sync applies to
    // the next call without a restart.
    const kb = KnowledgeBase.load();
    logger.info({ knowledge: kb.version, answers: kb.faq.entries.length }, 'knowledge base loaded');

    await withTimeout(ctx.connect(), 20_000, 'room connect');
    const caller = await withTimeout(ctx.waitForParticipant(), 20_000, 'waiting for caller');
    const { source, callerNumber } = callerInfo(caller);
    const afterCallSms = config.AGENT_PIPELINE === 'cascade' && (source === 'web' || config.SMS_ENABLED);
    const callId = ctx.room.name!;
    const startedAt = Date.now();
    reporter.send({ type: 'call-started', callId, source, callerNumber, startedAt });
    const maskedCaller = callerNumber ? `${callerNumber.slice(0, 4)}***` : undefined;
    logger.info({ source, caller: maskedCaller, threadpool: THREADPOOL_SIZE }, 'call started');

    const notify = (payload: object) =>
      ctx.room.localParticipant
        ?.publishData(new TextEncoder().encode(JSON.stringify(payload)), { reliable: true, topic: NOTICE_TOPIC })
        .catch((err: Error) => logger.warn({ err: err.message }, 'notice publish failed'));

    // What Chloe is handed for each answer (knowledge notes, tool results, back-office replies): to
    // the monitor, and on web demo calls to the caller's page too, to compare with what she says.
    let lookupCount = 0;
    const showLookup = (draft: LookupDraft) => {
      const lookup: LookupEvent = { ...draft, callId, id: `k${++lookupCount}`, ts: Date.now() };
      reporter.send({ type: 'lookup', lookup });
      if (source === 'web') void notify({ type: 'lookup', lookup });
    };

    let session: voice.AgentSession<CallUserData>;
    const live = config.AGENT_PIPELINE === 'live';

    // Fixed lines go through TTS; the speech-to-speech models have none, so they say them themselves.
    const speak = (text: string, allowInterruptions = true) =>
      config.AGENT_PIPELINE === 'cascade'
        ? session.say(text, { allowInterruptions })
        : session.generateReply({ instructions: `Say exactly: "${text}"`, allowInterruptions });

    const state = createCallState({
      callId,
      channel: source,
      callerNumber,
      callerParticipantId: caller.identity,
    });

    // GPT-Live owns its speech turns. Observe slow replies without interrupting
    // or injecting another reply. Other pipelines can give one waiting cue.
    const responseGuard = new ResponseGuard({
      mode: live ? 'observe' : 'recover',
      onSlow: (_turnId, elapsedMs) => {
        logger.warn({ thresholdMs: 3000, elapsedMs }, 'response target exceeded');
      },
      onRecovery: async () => {
        if (session.agentState === 'speaking' || session.userState === 'speaking') return;
        logger.info({ thresholdMs: 3000 }, 'waiting cue requested');
        await speak(WAITING_TEXT)
          .waitForPlayout()
          .catch((err: Error) => logger.warn({ err: err.message }, 'recovery not spoken'));
      },
      onError: (err) => logger.warn({ err: String(err) }, 'recovery handler failed'),
    });

    // Says the goodbye (when given), waits for it to play, then closes the call.
    let hungUp = false;
    let roomDeletion: Promise<boolean> | undefined;
    const hangup = async (goodbye?: string) => {
      if (hungUp) return;
      hungUp = true;
      responseGuard.close();
      if (goodbye) {
        // GPT-Live may decline a spoken request; hang up anyway rather than leave the line open.
        await speak(goodbye, false)
          .waitForPlayout()
          .catch((err: Error) => logger.warn({ err: err.message }, 'goodbye not spoken'));
      }
      // A human-owned call must survive AI departure. Do not remove the room.
      if (!aiMayCloseRoom(state)) {
        logger.info('human-owned call: AI will not delete the room');
        session.shutdown({ drain: true });
        return;
      }
      // Tell the browser this is a deliberate hang-up (not a dropped call), then close the room.
      await notify({ type: 'hangup' });
      roomDeletion = rooms.deleteRoom(callId).then(() => true, () => false);
      session.shutdown({ drain: true });
      await roomDeletion;
    };

    const services: CallServices = {
      callId,
      // In the cascade pipeline Chloe's words are in the history as text, so the read-back can be checked.
      requireLeadReadback: config.AGENT_PIPELINE === 'cascade',
      getSmsConsent(context) {
        if (config.AGENT_PIPELINE !== 'cascade') return undefined;
        const run = context as voice.RunContext<CallUserData>;
        return ended ? undefined : takeSmsConsent(state, run);
      },
      async saveLead(lead) {
        const full = { ...lead, callId, createdAt: Date.now() };
        try {
          await reporter.saveLead(full);
        } catch (err) {
          logger.error(
            { err: (err as Error).message, callId, eventType: lead.eventType, operationId: lead.operationId },
            'lead NOT saved',
          );
          throw err;
        }
        await notify({ type: 'lead-saved', lead: full });
        logger.info({ callId, eventType: lead.eventType, operationId: lead.operationId }, 'lead saved');
      },
      async transfer(department, reason) {
        const ts = Date.now();
        // A recovery must not speak over a transfer.
        responseGuard.cancel();
        if (source === 'web') {
          const transfer = { callId, department, reason, status: 'simulated' as const, ts };
          reporter.send({ type: 'transfer', transfer });
          await notify({ type: 'transfer', transfer });
          return { status: 'web-demo' };
        }
        const resolved = resolveTransferTarget(config, department);
        if (!resolved.target) {
          logger.warn({ department, routeReason: resolved.reason }, 'transfer route unavailable');
          reporter.send({ type: 'transfer', transfer: { callId, department, reason, status: 'unavailable', ts } });
          return { status: 'unavailable' };
        }
        try {
          // A timeout is not proof that no transfer was requested. Never redial it.
          await withTimeout(
            sip.transferSipParticipant(callId, caller.identity, toTelUri(resolved.target), {
              playDialtone: true,
            }),
            15_000,
            'SIP transfer',
          );
          setCallOwnership(state, 'human');
          reporter.send({
            type: 'transfer',
            transfer: { callId, department, reason, target: resolved.target, status: 'transferred', ts },
          });
          return { status: 'transferred' };
        } catch (err) {
          const error = (err as Error).message;
          const uncertain = /timed out/i.test(error);
          logger.error({ err: error, department, uncertain }, 'SIP transfer failed');
          reporter.send({
            type: 'transfer',
            transfer: {
              callId,
              department,
              reason,
              target: resolved.target,
              status: uncertain ? 'unknown' : 'failed',
              ts,
            },
          });
          return uncertain ? { status: 'unknown', error } : { status: 'failed', error };
        }
      },
      async endCall(goodbye) {
        // GPT-Live's voice model says the goodbye itself before delegating the hang-up.
        await hangup(live ? undefined : goodbye);
      },
      async searchKnowledge(question) {
        const { text, trace } = await kb.searchFaqTraced(question, new Date(), embedder);
        showLookup({ ...knowledgeLookup(trace, { sent: true, text }), kind: 'tool', tool: 'search_knowledge' });
        return text;
      },
      async lookupHours(query) {
        // The client's calendar answers venue hours directly; the API (dynamic hours service) is
        // only asked for other schedules or dates the calendar does not cover.
        if (query.schedule === 'venue') {
          const local = kb.lookupHours(query.date, new Date(), config.TIMEZONE);
          if (local.status === 'current') return local;
        }
        const params = new URLSearchParams();
        if (query.date) params.set('date', query.date);
        params.set('schedule', query.schedule);
        try {
          const res = await fetch(`${config.API_URL}/internal/hours?${params.toString()}`, {
            headers: { 'x-internal-secret': config.INTERNAL_API_SECRET },
            signal: AbortSignal.timeout(3000),
          });
          if (!res.ok) {
            return { status: 'unknown', date: query.date ?? '', schedule: query.schedule };
          }
          const parsed = hoursQueryResultSchema.safeParse(await res.json());
          if (!parsed.success || parsed.data.schedule !== query.schedule || (query.date && parsed.data.date !== query.date)) {
            return { status: 'unknown', date: query.date ?? '', schedule: query.schedule };
          }
          return parsed.data;
        } catch {
          return { status: 'unknown', date: query.date ?? '', schedule: query.schedule };
        }
      },
      async prepareLinkSms(params) {
        const res = await fetch(`${config.API_URL}/internal/messages/drafts`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-internal-secret': config.INTERNAL_API_SECRET,
          },
          body: JSON.stringify({
            callId,
            purpose: params.purpose,
            phone: params.phone,
            version: params.version,
            delivery: 'after_call',
          }),
          signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) {
          throw new Error(`SMS draft request failed with HTTP ${res.status}`);
        }
        const data = (await res.json()) as {
          draftId?: unknown;
          recipient?: unknown;
          version?: unknown;
        };
        if (
          typeof data.draftId !== 'string' ||
          typeof data.recipient !== 'string' ||
          data.version !== params.version
        ) {
          throw new Error('SMS draft response failed validation');
        }
        return { draftId: data.draftId, recipient: data.recipient, version: data.version };
      },
      async reviewLinkSms(params) {
        // Realtime models cannot prove they spoke the requested exact review here.
        if (config.AGENT_PIPELINE !== 'cascade') return undefined;
        const draft = state.pendingDraft;
        if (!draft || draft.id !== params.draftId || draft.version !== params.version || draft.recipient !== params.recipient || draft.purpose !== params.purpose) return undefined;
        const callerSequence = state.turnCount;
        responseGuard.cancel();
        const spokenNumber = params.recipient.split('').join(' ');
        const speech = session.say(`After this call ends, I will text the ${params.purpose === 'booking' ? 'booking' : 'location'} link to ${spokenNumber}. Shall I send it?`);
        try { await speech.waitForPlayout(); } catch { return undefined; }
        if (speech.interrupted || speech.exception() || state.pendingDraft !== draft || state.requestVersion !== params.version || state.turnCount !== callerSequence) return undefined;
        const review = { speechId: speech.id, completedAt: Date.now(), callerSequence };
        try {
          const res = await fetch(`${config.API_URL}/internal/messages/${encodeURIComponent(params.draftId)}/review`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-secret': config.INTERNAL_API_SECRET },
            body: JSON.stringify({ callId, expectedVersion: params.version, review }), signal: AbortSignal.timeout(3000),
          });
          return res.ok && state.pendingDraft === draft && state.turnCount === callerSequence ? review : undefined;
        } catch { return undefined; }
      },
      async cancelLinkSms(params) {
        try {
          const res = await fetch(
            `${config.API_URL}/internal/messages/${encodeURIComponent(params.draftId)}/cancel`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-internal-secret': config.INTERNAL_API_SECRET,
              },
              body: JSON.stringify({ callId }),
              signal: AbortSignal.timeout(3000),
            },
          );
          if (!res.ok) {
            logger.warn({ callId, status: res.status }, 'SMS draft cancel rejected');
          }
        } catch (err) {
          logger.warn({ err: (err as Error).message, callId }, 'SMS draft cancel failed');
        }
      },
      async sendLinkSms(params) {
        try {
          const res = await fetch(`${config.API_URL}/internal/messages/${encodeURIComponent(params.draftId)}/approve-after-call`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-internal-secret': config.INTERNAL_API_SECRET,
            },
            body: JSON.stringify({
              callId,
              expectedVersion: params.version,
              channel: source,
              consent: params.consent,
            }),
            signal: AbortSignal.timeout(6000),
          });
          return await readMessageResult(res);
        } catch (err) {
          logger.warn({ err: (err as Error).message, callId }, 'SMS send request failed');
          return { status: 'unknown' };
        }
      },
    };

    const callStart = new Date();
    const instructionArgs = { source, callerNumber, now: callStart, timezone: config.TIMEZONE, venueOpen: kb.calendar.status(callStart).open };
    // Core facts + this week's opening hours. Everything else is looked up per question.
    const knowledge = kb.promptKnowledge(instructionArgs.now, config.TIMEZONE);
    showLookup({ kind: 'card', text: knowledge, sent: true });
    const greetingClip = live ? (ctx.proc.userData.greetingClip as GreetingClip | undefined) : undefined;
    const liveInstructions = live ? buildLiveInstructions(knowledge, instructionArgs, { recordedOpening: Boolean(greetingClip) }) : undefined;
    const instructions = liveInstructions?.voice ?? buildInstructions(knowledge, instructionArgs, afterCallSms);

    session = new voice.AgentSession<CallUserData>(
      buildSessionOptions(
        config,
        { services, state },
        liveInstructions && { backendInstructions: liveInstructions.backend, vad: ctx.proc.userData.vad as VAD },
      ),
    );
    bindResponseGuard(session, responseGuard);

    // ── live transcript ──────────────────────────────────────────────
    // User lines stream as interim text, then the committed conversation item closes them.
    // Everything the caller says until Chloe replies is one line (GPT-Live commits a
    // sentence in pieces when the caller pauses mid-sentence).
    let userTurn = 0;
    let userFinals = '';
    let userTurnText = '';
    // Response latency, pipeline-agnostic: caller stops speaking → Chloe starts speaking.
    let callerStoppedAt: number | undefined;
    let responseMs: number | undefined;
    session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
      if (ev.oldState === 'speaking' && ev.newState === 'listening') callerStoppedAt = ev.createdAt;
    });
    session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
      if (ev.newState !== 'speaking' || callerStoppedAt === undefined) return;
      responseMs = Math.round(ev.createdAt - callerStoppedAt);
      callerStoppedAt = undefined;
    });
    const send = (e: Omit<TranscriptEvent, 'callId' | 'ts'>, ts = Date.now()) =>
      reporter.send({ type: 'transcript', event: { ...e, callId, ts } });

    session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (ev) => {
      const text = `${userTurnText} ${userFinals} ${ev.transcript}`.replace(/\s+/g, ' ').trim();
      if (ev.isFinal) userFinals = text.slice(userTurnText.length).trim();
      send({ id: `u${userTurn}`, role: 'user', kind: 'interim', text });
    });

    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      const item = ev.item;
      if (item.type !== 'message') return;
      const text = item.textContent ?? '';
      if (item.role === 'user') {
        // GPT-Live commits a sentence in pieces, often with their own spaces: keep one between words.
        userTurnText = `${userTurnText} ${text}`.replace(/\s+/g, ' ').trim();
        lastCallerLine = userTurnText;
        userFinals = '';
        recordCallerTurn(state, item.id);
        // Transcript items update request provenance and closing state. Audio
        // events own response timing; late fragments must not request more speech.
        callConcluded = false;
        clearTimeout(goodbyeTimer);
        send({ id: `u${userTurn}`, role: 'user', kind: 'final', text: userTurnText });
      } else if (item.role === 'assistant') {
        if (userTurnText) {
          userTurn += 1;
          userTurnText = '';
        }
        const m = item.metrics;
        // Bot lines arrive after playout; date them from when Chloe started speaking.
        const spokeAt = m?.startedSpeakingAt ? Math.round(m.startedSpeakingAt * 1000) : item.createdAt;
        send({ id: item.id, role: 'bot', kind: 'final', text }, spokeAt);
        if (item.interrupted) send({ id: item.id, role: 'bot', kind: 'interrupted' }, spokeAt);
        // Bind a closing decision to the exchange it judged. A later caller turn
        // increments the version and makes this result stale.
        if (live && text.trim()) void checkClosing(lastCallerLine, text, state.closingCheckVersion);
        if (userTurn === 0 || responseMs === undefined) return; // greeting: no caller turn to measure from
        // Item metrics are in seconds and only filled by the cascade pipeline.
        const ms = (s?: number) => (s === undefined ? undefined : Math.round(s * 1000));
        const metrics = { e2eMs: responseMs, llmTtftMs: ms(m?.llmNodeTtft), ttsTtfbMs: ms(m?.ttsNodeTtfb), frameworkE2eMs: ms(m?.e2eLatency) };
        responseMs = undefined;
        logger.info(metrics, 'turn latency');
        reporter.send({ type: 'metrics', callId, ts: Date.now(), metrics });
      }
    });

    // GPT-Live's voice model often wraps up a call without delegating the hang-up. When the last
    // exchange reads as a finished call and nobody speaks for a few seconds, close it ourselves.
    const GOODBYE_NET_MS = 5_000;
    let lastCallerLine = '';
    let goodbyeTimer: NodeJS.Timeout | undefined;
    let callConcluded = false;
    const effectPending = () =>
      state.transferStatus === 'requested' ||
      state.transferStatus === 'transferring' ||
      Boolean(state.pendingDraft?.consentMessageId && !state.pendingDraft.sentOperationId) ||
      responseGuard.awaitingAnswer;
    const armGoodbyeNet = () => {
      clearTimeout(goodbyeTimer);
      goodbyeTimer = setTimeout(() => {
        if (effectPending()) {
          logger.info('hangup held for pending effect');
          return;
        }
        logger.info('call wrapped up without end_call, hanging up');
        void hangup();
      }, GOODBYE_NET_MS);
    };
    const checkClosing = async (caller: string, chloe: string, version: number) => {
      clearTimeout(goodbyeTimer);
      const concluded = await callIsOver(caller, chloe);
      // Ignore a late judgement from an older exchange, a closed call, or a human-owned call.
      if (version !== state.closingCheckVersion || ended || !aiMayCloseRoom(state)) return;
      callConcluded = concluded;
      logger.debug({ callConcluded }, 'closing check');
      if (concluded) armGoodbyeNet();
    };
    // The caller talking pauses the timer; a "bye" back from them re-arms it.
    session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
      if (ev.newState === 'speaking') {
        clearTimeout(goodbyeTimer);
        callConcluded = false;
      } else if (ev.newState === 'listening' && callConcluded && !effectPending()) {
        armGoodbyeNet();
      }
    });

    // Dead air: after the session's away timeout (15 s of silence on both sides) check in once;
    // if the caller still says nothing, say goodbye and hang up.
    const HANGUP_AFTER_CHECK_IN_MS = 12_000;
    let checkedIn = false;
    let hangupTimer: NodeJS.Timeout | undefined;
    session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
      if (ev.newState === 'speaking') {
        clearTimeout(hangupTimer);
        checkedIn = false;
      } else if (ev.newState === 'away' && !checkedIn) {
        if (effectPending()) {
          logger.info('dead-air check held for pending effect');
          return;
        }
        checkedIn = true;
        void speak('Are you still there?')
          .waitForPlayout()
          .then(() => {
            hangupTimer = setTimeout(() => {
              if (effectPending()) {
                logger.info('dead-air hangup held for pending effect');
                return;
              }
              logger.info('caller silent, hanging up');
              void hangup("I'll let you go. Thanks for calling LeMans, bye!");
            }, HANGUP_AFTER_CHECK_IN_MS);
          });
      }
    });

    session.on(voice.AgentSessionEventTypes.FunctionToolsExecuted, (ev) => {
      // Tool arguments and results can hold phone numbers and personal data: only names in the log.
      // The cards go to the monitor (staff) and to the caller's own demo page.
      for (const call of ev.functionCalls) {
        logger.info({ tool: call.name }, 'tool ran');
        if (call.name === 'search_knowledge') continue; // shown with its matches by services.searchKnowledge
        const output = ev.functionCallOutputs.find((o) => o?.callId === call.callId);
        showLookup(toolLookup(call.name, call.args, output?.output, output?.isError));
      }
    });

    session.on(voice.AgentSessionEventTypes.Error, (ev) => {
      logger.error({ err: String(ev.error) }, 'session error');
      // Live mode records this failure without injecting another model reply.
      responseGuard.failCurrent();
    });

    let ended = false;
    let finishTask: Promise<void> | undefined;
    const finish = (reason: string): Promise<void> => {
      if (finishTask) return finishTask;
      finishTask = (async () => {
      ended = true;
      responseGuard.close();
      clearTimeout(hangupTimer);
      clearTimeout(goodbyeTimer);
      // An unsent, unconfirmed draft is cancelled on disconnect. A submitted
      // operation stays in the store for its later receipt.
      const draft = state.pendingDraft;
      if (draft && !draft.scheduledAfterCall && !draft.sentOperationId && !draft.submissionState && services.cancelLinkSms) {
        await services
          .cancelLinkSms({ draftId: draft.id, version: draft.version })
          .catch(() => undefined);
      }
      reporter.send({ type: 'call-ended', callId, endedAt: Date.now(), reason });
      await reporter.flush();
      const deleted = roomDeletion ? await roomDeletion : false;
      if (reason === voice.CloseReason.PARTICIPANT_DISCONNECTED || deleted) {
        const approved = state.pendingDraft?.scheduledAfterCall ? state.pendingDraft.id : undefined;
        await reporter.completeMessages(callId, deleted ? 'room_deleted' : 'caller_disconnected', approved)
          .catch(() => logger.error({ callId, code: 'post_call_sms_dispatch_failed' }, 'After-call SMS needs review'));
      }
      logger.info({ reason, usage: session.usage }, 'call ended');
      })();
      return finishTask;
    };
    session.on(voice.AgentSessionEventTypes.Close, (ev) => void finish(ev.reason));
    ctx.addShutdownCallback(() => finish('job_shutdown'));

    // Cascade: each LLM turn gets Le Mans's matching answers just before the caller's message.
    // Speech-to-speech models have no text turn to edit: realtime uses search_knowledge, and
    // GPT-Live gets the same notes while the caller is still talking (below).
    let lastCascadeLookup = '';
    const knowledgeNote =
      config.AGENT_PIPELINE === 'cascade'
        ? createKnowledgeProvider(kb, {
            timezone: config.TIMEZONE,
            embedder,
            embedTimeoutMs: EMBED_TIMEOUT_REPLY_MS,
            onLookup: (trace, note) => {
              // The note is rebuilt for every generation of a turn (tool steps too): show it once.
              const key = `${trace.query}\n${note ?? ''}`;
              if (key === lastCascadeLookup) return;
              lastCascadeLookup = key;
              showLookup(knowledgeLookup(trace, { sent: Boolean(note), text: note }));
            },
          })
        : undefined;
    const greetingMode = config.AGENT_PIPELINE === 'cascade' ? 'say' : greetingClip ? 'clip' : 'generate';
    const agent = new Receptionist(instructions, greetingMode, afterCallSms, knowledgeNote, greetingClip);
    await session.start({ agent, room: ctx.room, inputOptions: { closeOnDisconnect: true } });

    if (live) {
      // What the voice model hands to the backend, and what the backend does with it.
      const duplex = agent.duplexSession as openai.realtime.GPTLiveSession;

      // GPT-Live's instructions are fixed at session start, so knowledge for each question goes in
      // as silent notes while the caller is still talking (the model hears the audio; we read the
      // transcript). Each answer is sent once per call, each note stays under the 500-token cap.
      const sentAnswers = new Set<string>();
      const sentNotes = new Set<string>();
      // GPT-Live commits one caller sentence in pieces when they pause, so the query is everything
      // the caller said since Chloe last spoke, plus their two previous turns for follow-ups.
      const callerTurns: string[] = [];
      let turnSoFar = '';
      let lastLine = '';
      let lastAt = 0;
      // Whether this caller turn already has a lookup card on the demo page and monitor.
      let turnShown = false;
      const addNotes = async (segment: string, final: boolean) => {
        const line = `${turnSoFar} ${segment}`.trim();
        if (!line || (!final && (line.length - lastLine.length < 8 || Date.now() - lastAt < 350))) return;
        lastLine = line;
        lastAt = Date.now();
        const turns: ConversationTurn[] = [...callerTurns.slice(-2), line].map((text) => ({ role: 'user', text }));
        const earlier = new Set(sentAnswers);
        const trace = await kb.traceAsync(turns, {
          now: new Date(),
          timezone: config.TIMEZONE,
          exclude: sentAnswers,
          maxChars: 1600,
          embedder,
          embedTimeoutMs: EMBED_TIMEOUT_NOTE_MS,
        });
        const note = trace.context;
        if (ended) return;
        if (!note || sentNotes.has(note.text)) {
          // Nothing new for Chloe. Still show the search once per turn, so a tester can see why
          // (not for lines with nothing to search, such as "thanks, bye", or the caller's details).
          if (final && !turnShown && trace.hits.length > 0 && !trace.details) {
            turnShown = true;
            showLookup(knowledgeLookup(trace, { sent: false, earlier }));
          }
          return;
        }
        sentNotes.add(note.text);
        for (const id of note.faqIds) sentAnswers.add(id);
        duplex.appendThinking(note.text);
        turnShown = true;
        showLookup(knowledgeLookup(trace, { sent: true, earlier }));
        logger.debug({ answers: note.faqIds, hours: note.hours, menu: note.menu, semantic: note.semantic }, 'knowledge note added');
      };
      // One at a time, so two transcript updates never send the same answer twice.
      let noteChain: Promise<void> = Promise.resolve();
      session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (ev) => {
        noteChain = noteChain
          .then(() => addNotes(ev.transcript, ev.isFinal))
          .catch((err) => logger.warn({ err: String(err) }, 'knowledge note failed'));
      });

      // GPT-Live sometimes agrees to put the caller through ("Sure, one moment.") without delegating
      // the transfer, and the line goes quiet. When Chloe commits to a transfer and the back office has
      // not called transfer_call by the time it goes quiet, run the same transfer the tool would
      // (policy checks included) and have Chloe say how it went.
      let lastBackendAt = 0;
      let lastTransferCallAt = 0;
      let promiseTimer: NodeJS.Timeout | undefined;
      const watchTransferPromise = (item: llm.ChatMessage, history: ConversationTurn[]) => {
        const reply = item.textContent ?? '';
        // A line the caller cut off is no promise: they may have changed their mind.
        if (item.interrupted || !promisesTransfer(reply, history)) return;
        // Chloe's lines arrive after playout, so the window opens shortly before she started speaking.
        const spokeAt = item.metrics?.startedSpeakingAt ? item.metrics.startedSpeakingAt * 1000 : item.createdAt;
        const since = Math.min(spokeAt, Date.now()) - TRANSFER_PROMISE_LOOKBACK_MS;
        const promisedAt = Date.now();
        const department = promisedDepartment(reply, history, state);
        const reason = transferReason(history);
        const check = () => {
          const inProgress = !['idle', 'failed', 'unavailable'].includes(state.transferStatus);
          if (ended || inProgress || lastTransferCallAt >= since) return;
          const now = Date.now();
          if (now - lastBackendAt < BACKEND_QUIET_MS && now - promisedAt < TRANSFER_PROMISE_MAX_WAIT_MS) {
            promiseTimer = setTimeout(check, 500);
            return;
          }
          if (!kb.calendar.status(new Date()).open) {
            // After hours nobody can take the call: the rule is a callback, not a transfer.
            logger.warn({ department, reply }, 'transfer promised after hours: offering a callback');
            session.generateReply({ instructions: AFTER_HOURS_TRANSFER });
            return;
          }
          logger.warn({ department, reply }, 'transfer promised but not delegated: transferring');
          void performTransfer({ services, state }, department, reason)
            .catch(() => 'The transfer did not connect. Apologise and offer to take their details for a callback.')
            .then((outcome) => {
              // After a real transfer the caller is with staff; otherwise Chloe explains and offers a callback.
              if (!ended && state.transferStatus !== 'transferred') session.generateReply({ instructions: outcome });
            });
        };
        clearTimeout(promiseTimer);
        promiseTimer = setTimeout(check, TRANSFER_PROMISE_GRACE_MS);
      };

      // Who said what, in order: the caller's words since Chloe last spoke make one turn.
      const history: ConversationTurn[] = [];
      session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
        if (ev.item.type !== 'message' || !ev.item.textContent) return;
        if (ev.item.role === 'user') turnSoFar = `${turnSoFar} ${ev.item.textContent}`.trim();
        else if (ev.item.role === 'assistant') {
          if (turnSoFar) {
            callerTurns.push(turnSoFar);
            history.push({ role: 'user', text: turnSoFar });
            turnSoFar = '';
            lastLine = '';
            turnShown = false;
          }
          watchTransferPromise(ev.item, history);
          history.push({ role: 'assistant', text: ev.item.textContent });
        }
      });

      duplex.on('openai_server_event_received', (ev) => {
        if (ev.type === 'session.delegation.created') {
          lastBackendAt = Date.now();
          logger.info({ delegation: ev.delegation?.id }, 'GPT-Live delegated');
        }
        if (ev.type !== 'response.event') return;
        lastBackendAt = Date.now();
        if (ev.event?.type !== 'response.output_item.done') return;
        const item = (ev.event as { item?: BackendItem }).item;
        if (item?.type === 'function_call' && item.name === 'transfer_call') lastTransferCallAt = Date.now();
        logger.info({ delegation: ev.delegation_id, kind: item?.type, tool: item?.name }, 'GPT-Live backend output');
        // The back office's written answer, which the voice model then speaks in its own words.
        if (item?.type === 'message') {
          const text = backendMessageText(item);
          if (text) showLookup({ kind: 'backend', text, sent: true });
        }
      });
    }
  },
});

// Explicit dispatch: the agent only joins rooms that ask for it by name
// (web tokens and the SIP dispatch rule), never every room on the server.
cli.runApp(
  new ServerOptions({
    agent: fileURLToPath(import.meta.url),
    agentName: config.AGENT_NAME,
    loadThreshold: config.AGENT_LOAD_THRESHOLD,
    // A dev laptop's CPU spikes (browser, bundler) make LiveKit skip the worker; only
    // servers should shed calls on load.
    loadFunc: config.NODE_ENV === 'production' ? undefined : async () => 0,
  }),
);
