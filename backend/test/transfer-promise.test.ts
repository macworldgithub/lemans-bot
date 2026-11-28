import { describe, expect, it } from 'vitest';

import { evaluatePolicy } from '../src/agent/policy.js';
import { createCallState } from '../src/agent/state.js';
import { performTransfer } from '../src/agent/tools.js';
import { promisedDepartment, promisesTransfer, transferReason } from '../src/agent/transfer-promise.js';
import type { ConversationTurn } from '../src/knowledge/index.js';

const caller = (text: string): ConversationTurn => ({ role: 'user', text });
const chloe = (text: string): ConversationTurn => ({ role: 'assistant', text });

describe('transfer promises (GPT-Live guard)', () => {
  it('spots Chloe saying she is putting the caller through', () => {
    for (const line of [
      // Said in real GPT-Live test calls that then never delegated the transfer:
      "Of course. I'll put you through to the corporate team now. One moment.",
      "Okay, one moment. I'll put you through to the corporate team.",
      'Sure, I can put you through to the corporate team. One moment.',
      'Sure. Just a moment while I connect you to that team.',
      'Sure, let me connect you with our events team.',
      'Transferring you now.',
      "I'm putting you through to the duty manager.",
    ]) {
      expect(promisesTransfer(line), line).toBe(true);
    }
  });

  it('ignores offers, refusals, demo explanations and read-backs', () => {
    for (const line of [
      "If you'd like a tailored quote, I can pop you through to our events team now. Would you like me to do that?",
      "We're in the web demo right now, so I can't actually transfer you, but I can take your name and phone number for a callback.",
      "I'm sorry, I can't transfer this web demo, but on a real call, I'd put you through to the corporate events team.",
      'Would you like me to put you through to the events team?',
      "I'll pass your details on to the team.",
      'Got it. You said oh four one two, three four five, six seven eight. Is that right?',
      "Thanks, Jake. I'll just check something quickly.",
      'If you like, I can pass you to the events team or you can email customerservice at lemansgokarts dot com dot au.',
      "If you'd like, I can connect you with our events team now or take your details for a package recommendation. What would you prefer?",
      'I can put you through to our events team to talk through a corporate package right now. Would you like that?',
      "Sure, one moment, I'll check with the team.",
      'Sure, one moment.',
    ]) {
      expect(promisesTransfer(line), line).toBe(false);
    }
  });

  it('treats a plain yes to a transfer request as a promise', () => {
    // The real call: Chloe offered, the caller asked for the corporate team, she said "Sure, one moment." and went quiet.
    const offered = [
      caller("Hi, what's your price for a team building 40 staff"),
      chloe("That depends on what you're after. If you'd like, I can put you through to our events team."),
      caller('Yes please, put me through to the corporate team'),
    ];
    expect(promisesTransfer('Sure, one moment.', offered)).toBe(true);
    expect(promisesTransfer('Of course.', offered)).toBe(true);
    // A yes to her offer counts even without the words "put me through".
    const accepted = [chloe('I can put you through to our events team. Would you like that?'), caller("Yeah, that'd be great.")];
    expect(promisesTransfer('No problem, one moment.', accepted)).toBe(true);
    expect(promisesTransfer('Okay.', [caller('Can I speak to the manager please?')])).toBe(true);
  });

  it('does not treat other answers to a transfer request as a promise', () => {
    const asked = [caller('Put me through to the corporate team')];
    for (const reply of [
      "We're closed right now, so no one can take a transfer. I can take your details for a callback.",
      'Sure, can I grab your name first?',
      'Go karts are best booked online at lemansgokarts dot com dot au.',
    ]) {
      expect(promisesTransfer(reply, asked), reply).toBe(false);
    }
    // Answering a question is not agreeing to a transfer.
    const party = [caller('Can I talk to someone about a kids party?')];
    expect(promisesTransfer('Sure! Kids parties include racing, food and a party room, depending on age and availability.', party)).toBe(false);
    // A yes to something else is not a transfer request.
    expect(promisesTransfer('Sure, one moment.', [chloe('Would you like the menu?'), caller('Yes please')])).toBe(false);
    // Only the caller's turn right before the reply counts.
    expect(promisesTransfer('Sure, one moment.', [caller('Put me through to the corporate team'), chloe('Are you still there?')])).toBe(false);
  });

  it('picks the team Chloe named, then the recorded request, then what the caller said', () => {
    const none = { requestKind: 'unknown' as const, eventType: undefined };
    expect(promisedDepartment("I'll put you through to the corporate team.", [], none)).toBe('corporate');
    expect(promisedDepartment('Let me connect you with the duty manager.', [], none)).toBe('duty_manager');
    expect(promisedDepartment("I'll put you through to our events team.", [], none)).toBe('reservations');
    expect(promisedDepartment("I'll put you through now.", [], { requestKind: 'complaint', eventType: undefined })).toBe('duty_manager');
    expect(promisedDepartment("I'll put you through now.", [], { requestKind: 'event', eventType: 'corporate team building day' })).toBe('corporate');
    expect(promisedDepartment("I'll put you through now.", [], { requestKind: 'event', eventType: 'kids party' })).toBe('reservations');
    // Nothing recorded (no delegation at all): the caller's words decide.
    const corporate = [caller("Hi, what's your price for a team building 40 staff"), chloe('That depends.'), caller('Put me through please')];
    expect(promisedDepartment('Sure, one moment.', corporate, none)).toBe('corporate');
    expect(promisedDepartment('Sure, one moment.', [caller('Can I talk to someone about a birthday party?')], none)).toBe('reservations');
    expect(promisedDepartment('Sure, one moment.', [caller('I want to complain, put me through to the manager')], none)).toBe('duty_manager');
  });

  it('gives the policy the caller words, so an unrecorded corporate request can still be put through', () => {
    const history = [caller("Hi, what's your price for a team building 40 staff"), chloe('That depends.'), caller('Yes please, put me through')];
    const reason = transferReason(history);
    expect(reason).toContain('team building 40 staff');
    const state = createCallState({ callId: 'c' });
    expect(evaluatePolicy(state, { type: 'transfer', department: 'corporate', reason }).allowed).toBe(true);
    // Casual bookings still go online.
    const casual = transferReason([caller('Put me through to bookings, I want go karts for six tonight')]);
    expect(evaluatePolicy(state, { type: 'transfer', department: 'reservations', reason: casual }).recommendedAction).toBe('direct_to_website');
  });

  it('runs one policy-checked transfer per call, as the tool does', async () => {
    const transfers: string[] = [];
    const services = {
      callId: 'c',
      saveLead: async () => undefined,
      endCall: async () => undefined,
      transfer: async (department: string) => {
        transfers.push(department);
        return { status: 'web-demo' as const };
      },
    };
    const userData = { services, state: createCallState({ callId: 'c' }) };
    expect(await performTransfer(userData, 'corporate', 'Caller wants a corporate team building day.')).toMatch(/web demo.*callback/);
    expect(await performTransfer(userData, 'corporate', 'Caller wants a corporate team building day.')).toMatch(/already requested/);
    expect(transfers).toEqual(['corporate']);
    // Casual bookings still go online, guard or not.
    const casual = { services, state: createCallState({ callId: 'd' }) };
    casual.state.requestKind = 'casual_booking';
    expect(await performTransfer(casual, 'reservations', 'Wants to book go karts.')).toMatch(/Policy notice/);
  });
});
