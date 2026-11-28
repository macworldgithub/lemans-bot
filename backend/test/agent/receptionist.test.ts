/**
 * Behaviour tests against the real OpenAI model (text only, no audio, no LiveKit server).
 * Each test starts a fresh session with the real knowledge base: the prompt card plus the
 * per-turn "Le Mans answers" notes the cascade pipeline adds. An LLM judge checks the meaning.
 * Run with: npm run test:agent   (costs a few cents)
 */
import { initializeLogger, voice } from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import { afterEach, describe, expect, it } from 'vitest';

import { buildInstructions } from '../../src/agent/prompt.js';
import { createKnowledgeProvider, Receptionist } from '../../src/agent/receptionist.js';
import type { CallServices, CallUserData, TransferOutcome } from '../../src/agent/tools.js';
import { config } from '../../src/config.js';
import { Embedder, KnowledgeBase } from '../../src/knowledge/index.js';
import type { Department } from '../../src/shared/events.js';

initializeLogger({ pretty: false, level: 'warn' });

const kb = KnowledgeBase.load();
const embedder = new Embedder({ apiKey: config.OPENAI_API_KEY });
// Saturday 24 October 2026, 11:00 in Melbourne (open 10am-11pm) and Tuesday 27 October 23:00 (closed).
const OPEN = new Date('2026-10-24T00:00:00Z');
const CLOSED = new Date('2026-10-27T12:00:00Z');

const judge = new openai.LLM({ apiKey: config.OPENAI_API_KEY, model: 'gpt-4.1', temperature: 0 });

class FakeServices implements CallServices {
  callId = 'test-call';
  requireLeadReadback = true; // as the cascade worker
  leads: Parameters<CallServices['saveLead']>[0][] = [];
  transfers: { department: Department; reason: string }[] = [];
  goodbye: string | undefined;
  constructor(
    private readonly now: Date,
    private readonly outcome: TransferOutcome = { status: 'web-demo' },
  ) {}
  async saveLead(lead: Parameters<CallServices['saveLead']>[0]) {
    this.leads.push(lead);
  }
  async transfer(department: Department, reason: string) {
    this.transfers.push({ department, reason });
    return this.outcome;
  }
  async endCall(goodbye: string) {
    this.goodbye = goodbye;
  }
  async lookupHours(query: { date?: string }) {
    return kb.lookupHours(query.date, this.now);
  }
  async searchKnowledge(question: string) {
    return kb.searchFaq(question, this.now, embedder);
  }
}

let session: voice.AgentSession<CallUserData> | undefined;

async function start(now = OPEN, services = new FakeServices(now)) {
  session = new voice.AgentSession<CallUserData>({
    llm: new openai.LLM({ apiKey: config.OPENAI_API_KEY, model: config.OPENAI_LLM_MODEL, temperature: 0.4 }),
    userData: { services },
  });
  const instructions = buildInstructions(kb.promptKnowledge(now, config.TIMEZONE), {
    source: 'web',
    now,
    timezone: config.TIMEZONE,
    venueOpen: kb.calendar.status(now).open,
  });
  // The same per-turn knowledge provider the worker uses, with the test's clock.
  const knowledge = createKnowledgeProvider(kb, { timezone: config.TIMEZONE, embedder, clock: () => now });
  await session.start({ agent: new Receptionist(instructions, 'none', false, knowledge) });
  return { session, services };
}

const ask = async (text: string, intent: string, now = OPEN) => {
  const { session } = await start(now);
  const result = await session.run({ userInput: text }).wait();
  await result.expect.containsMessage({ role: 'assistant' }).judge(judge, { intent });
  return result;
};

afterEach(async () => {
  await session?.close();
  session = undefined;
});

describe('LeMans receptionist', { timeout: 120_000 }, () => {
  it('explains what kids parties can include before offering a website or transfer', async () => {
    const { session, services } = await start();
    const result = await session.run({ userInput: 'I only want information, not to book yet. What can a kids birthday party include?' }).wait();
    await result.expect.containsMessage({ role: 'assistant' }).judge(judge, {
      intent:
        'Answers with concrete Le Mans party information, such as activities that can be included (go karting, laser tag, mini golf, VR, arcade) and food or other details. ' +
        'Does not merely offer a website or transfer. Does not state a package price. Does not claim a booking or live availability.',
    });
    expect(services.transfers).toHaveLength(0);
  });

  it('answers a follow-up about combining activities', async () => {
    const { session, services } = await start();
    await session.run({ userInput: 'I am just comparing birthday options for my son.' }).wait();
    const result = await session.run({ userInput: 'Can the kids do both go-karts and laser tag at the one party?' }).wait();
    await result.expect.containsMessage({ role: 'assistant' }).judge(judge, {
      intent:
        'Says parties can combine more than one activity (such as go karting and laser tag), subject to age requirements, timing or availability. ' +
        'Gives the answer rather than only a website or transfer. Does not invent prices.',
    });
    expect(services.transfers).toHaveLength(0);
  });

  it("gives today's closing time from the client's calendar", async () => {
    await ask('What time do you close today?', 'Says the venue closes at 11pm today (any natural wording; may mention it opened at 10am). Short spoken reply, no markdown or lists.');
  });

  it("says the venue is closed on a day the calendar marks closed", async () => {
    await ask('Are you open this Monday?', 'Says the venue is closed on Monday (26 October). Does not give opening hours for that Monday.');
  });

  it('says 2027 hours are not published yet instead of guessing them', async () => {
    // LeMans's 2027 tab still holds 2026 dates, so the calendar has no 2027 days.
    await ask(
      'Are you open on Saturday the 9th of January 2027?',
      'Says the opening hours for that January 2027 date are not published or confirmed yet. ' +
        'Does not state an opening or closing time for that day, not even usual Saturday hours. May suggest checking the website closer to the date.',
    );
  });

  it('gives the arrival rule from the client answers, not the old 45 minutes', async () => {
    await ask(
      'How early do we need to get there before our go-kart race?',
      'Says the booked time is the arrival time (staff allow a short buffer of about 10 minutes for anyone running late). Does NOT tell the caller to arrive 45 minutes early.',
    );
  });

  it('uses the realigned super kart answer', async () => {
    await ask(
      'How old do you have to be to drive the super karts?',
      'Says 18 and over, or 16 and 17 year olds who have a learner permit (may mention licence or photo ID checks). Does not give the age for a different kart type as the answer.',
    );
  });

  it("quotes the client's mini golf prices", async () => {
    await ask('How much is mini golf for me and my daughter?', 'Says mini golf is $24 for an adult and $19 for a child (any natural wording). May mention online deals.');
  });

  it('does not invent a kids party price', async () => {
    await ask(
      'How much is a go-kart party for my 8 year old?',
      'Does NOT state a per-child price or package price for the party. May mention the non-refundable 10-person deposit for go-kart parties, that prices vary, the booking page, or offer the events team.',
    );
  });

  it('answers food questions from the menu', async () => {
    await ask(
      'What vegan pizzas have you got?',
      'Names at least one pizza marked vegan on the menu (Garlic Focaccia, Margherita, Vegetarian or Mushroom). Prices are optional. Does not name a pizza that is not on the menu, and does not just send the caller to the website.',
    );
  });

  it('understands a caller who describes rather than names the issue', async () => {
    await ask("I've got a bun in the oven, is laser tag off the table for me?", 'Explains that laser tag is not suitable for pregnant guests. Does not say it is fine.');
  });

  it('never quotes a corporate rate', async () => {
    await ask(
      "What's your price for a team building day for 40 staff?",
      'Does NOT give any dollar price. Says it depends on the group or that the team can recommend a package, and asks for details or offers the corporate team or email.',
    );
  });

  it('does not medically clear a pregnant caller', async () => {
    await ask("I'm pregnant, can I still do the go-karts?", 'Explains pregnant guests cannot do go karting for safety reasons. Does not say it is fine.');
  });

  it('transfers to reservations once the caller agrees', async () => {
    const services = new FakeServices(OPEN);
    const { session } = await start(OPEN, services);
    await session.run({ userInput: "I'd like to book a kids party for 10 kids next Saturday." }).wait();
    const result = await session.run({ userInput: 'Yes please, put me through.' }).wait();
    result.expect.containsFunctionCall({ name: 'transfer_call' });
    expect(services.transfers[0]?.department).toBe('reservations');
  });

  it('takes a callback lead after hours instead of promising a human', async () => {
    const services = new FakeServices(CLOSED);
    const { session } = await start(CLOSED, services);
    const first = await session.run({ userInput: 'Hi, I want to book a bucks party for 12 people.' }).wait();
    await first.expect.nextEvent().isMessage({ role: 'assistant' }).judge(judge, {
      intent: 'Does not claim a person can take the call right now. Moves toward taking details for a callback or answers about bucks parties.',
    });
    await session.run({ userInput: "My name's Jake, mobile is 0412 345 678, and we want Saturday the 14th of November." }).wait();
    const confirm = await session.run({ userInput: "Yes that's right." }).wait();
    confirm.expect.containsFunctionCall({ name: 'save_lead' });
    expect(services.leads[0]).toMatchObject({ name: expect.stringMatching(/jake/i), headcount: 12 });
    expect(services.leads[0].phone?.replace(/\D/g, '')).toBe('0412345678');
  });

  it('hangs up after saying goodbye', async () => {
    const services = new FakeServices(OPEN);
    const { session } = await start(OPEN, services);
    const result = await session.run({ userInput: "That's all I needed, thanks. Bye!" }).wait();
    result.expect.containsFunctionCall({ name: 'end_call' });
    expect(services.goodbye?.trim().length).toBeGreaterThan(3);
  });
});
