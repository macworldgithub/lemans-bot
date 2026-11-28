/**
 * GPT-Live sometimes agrees to put the caller through ("Sure, one moment.") without delegating the
 * transfer, and the line goes quiet. These helpers decide whether Chloe's reply committed to a
 * transfer, from her words and from what the caller had just asked, and pick the team and the
 * reason, so the worker can run the transfer itself when the back office never does.
 */
import type { ConversationTurn } from '../knowledge/index.js';
import type { Department } from '../shared/events.js';
import type { CallState } from './state.js';

/** "put you through", "connect you to the team", "transfer you". */
const CONNECT = String.raw`(put|putting|transfer|transferring|connect|connecting|pass|passing)\b[^.?!]*\b(through|you|over)\b`;

/** "I'll put you through", "let me connect you", "one moment while I transfer you", "transferring you now". */
const PROMISE = new RegExp(
  String.raw`\b(i'?ll|i will|let me|i'?m going to|i am going to|i'?m|while i|as i)\s+(just\s+|now\s+)?${CONNECT}` +
    String.raw`|\b(putting you through|transferring you|connecting you)\b`,
  'i',
);
/** "Sure, I can put you through to the corporate team. One moment." Without the hold it is an offer. */
const CAN = new RegExp(String.raw`\bi can\s+(just\s+|now\s+)?${CONNECT}`, 'i');
const MENTIONS_TRANSFER = new RegExp(CONNECT, 'i');
const HOLD =
  /\b(one moment|just a moment|a moment|one sec(ond)?|just a sec(ond)?|hold on|hang on|bear with me|right away|straight away|stay on the line|hold the line)\b/i;
const AGREES = /^\W*(sure|of course|no problem|no worries|certainly|absolutely|okay|ok|alright|all right|will do|yes|yep|great|perfect)\b/i;

/** Offers, refusals, demo explanations and other ways to help are not promises. */
const NOT_A_PROMISE =
  /\b(can'?t|cannot|can not|unable|not able|won'?t|would|could|if you('d| would)? like|do you want|shall i|should i|real call|demo|details|message|note|request|information|closed|online|website|email|call (you )?back|callback)\b/i;

/** "Put me through to the corporate team", "transfer me", "can I speak to someone". */
const ASKS_FOR_TRANSFER = new RegExp(
  String.raw`\b(put|transfer|connect|pass|send|patch)\s+me\s+(through|to|over|across|on|with)\b` +
    String.raw`|\b(speak|talk)\s+(to|with)\s+(a\s+|an\s+|the\s+|your\s+)?(real\s+|actual\s+|duty\s+)?` +
    String.raw`(person|human|someone|somebody|anyone|manager|staff member|(events|corporate|party|bookings?|reservations|functions?) team|reception|receptionist)\b`,
  'i',
);
/** "Yes please", "yeah, that'd be great", "go ahead". */
const YES =
  /^\W*(yes|yeah|yep|yup|sure|please|ok(ay)?|alright|go ahead|sounds good|that('d| would) be (great|good|lovely|perfect|awesome)|perfect|great|definitely|absolutely)\b/i;
/** "If you'd like, I can put you through...", "Would you like me to transfer you?", "Before I put you through, ...?" */
const OFFER = /\?|\b(if you('d| would)? like|want me to|happy to|i can|before i)\b/i;

const sentences = (text: string) => text.split(/(?<=[.!?])\s+/).filter((s) => s.trim());

/** Chloe says she is putting the caller through. */
function saysTransferring(reply: string): boolean {
  const asks = reply.includes('?');
  return sentences(reply).some((s) => {
    if (s.trim().endsWith('?') || NOT_A_PROMISE.test(s)) return false;
    return PROMISE.test(s) || (CAN.test(s) && !asks && HOLD.test(reply));
  });
}

/** The caller's turn right before the reply asked to be put through, or said yes to Chloe's offer. */
function callerAskedForTransfer(history: ConversationTurn[]): boolean {
  const last = history.at(-1);
  if (last?.role !== 'user') return false;
  if (ASKS_FOR_TRANSFER.test(last.text)) return true;
  const offer = history.at(-2);
  return offer?.role === 'assistant' && MENTIONS_TRANSFER.test(offer.text) && OFFER.test(offer.text) && YES.test(last.text);
}

/** A plain yes to that request: a hold, a transfer mention or a short "Sure.", with no question, refusal or other help. */
function agrees(reply: string): boolean {
  if (reply.includes('?') || NOT_A_PROMISE.test(reply)) return false;
  const words = reply.trim().split(/\s+/).length;
  return HOLD.test(reply) || MENTIONS_TRANSFER.test(reply) || (AGREES.test(reply) && words <= 5);
}

/**
 * True when Chloe's reply commits to a transfer: she says she is putting the caller through, or the
 * caller had just asked for one (or said yes to her offer) and she simply agreed ("Sure, one moment.").
 * `history` is the conversation before the reply, oldest first.
 */
export function promisesTransfer(reply: string, history: ConversationTurn[] = []): boolean {
  return saysTransferring(reply) || (callerAskedForTransfer(history) && agrees(reply));
}

const CORPORATE = /\b(corporate|team[- ]?building|company|companies|work (do|function|event|party)|staff|colleagues|business|office|clients?|conference)\b/i;
const EVENT = /\b(part(y|ies)|birthdays?|bucks|hens|functions?|events?|celebration)\b/i;
const COMPLAINT = /\b(manager|complain\w*|refund|dispute|unhappy|injur\w*|accident|incident|emergency)\b/i;

/** The team Chloe named, if she named one. */
function teamNamed(text: string): Department | undefined {
  if (/\bmanager\b/i.test(text)) return 'duty_manager';
  if (/\bcorporate\b/i.test(text)) return 'corporate';
  if (/\b(reservations|events? team|party team|bookings?)\b/i.test(text)) return 'reservations';
  return undefined;
}

/**
 * The team to put the caller through to: the one Chloe named, else the recorded request, else what
 * the caller said, in the same order the call policy classifies requests (events before complaints).
 */
export function promisedDepartment(
  reply: string,
  history: ConversationTurn[],
  state: Pick<CallState, 'requestKind' | 'eventType'>,
): Department {
  const named = teamNamed(reply);
  if (named) return named;
  if (state.requestKind === 'complaint' || state.requestKind === 'safety') return 'duty_manager';
  if (state.requestKind === 'existing_booking') return 'reservations';
  const said = [state.eventType ?? '', ...history.filter((t) => t.role === 'user').map((t) => t.text)].join(' ');
  if (CORPORATE.test(said)) return 'corporate';
  if (state.requestKind === 'event' || EVENT.test(said)) return 'reservations';
  if (COMPLAINT.test(said)) return 'duty_manager';
  return 'reservations';
}

/** The reason passed to staff and to the policy check: the caller's own recent words. */
export function transferReason(history: ConversationTurn[]): string {
  const said = history
    .filter((t) => t.role === 'user')
    .slice(-3)
    .map((t) => t.text.trim())
    .join(' / ');
  return `Caller asked to be put through. They said: "${said.slice(-400)}"`;
}
