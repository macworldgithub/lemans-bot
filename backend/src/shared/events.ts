// Wire format between the agent worker, the API and the browser.
// The frontend keeps a copy of these shapes in frontend/src/lib/transcript.ts.

export type CallSource = 'web' | 'phone';
export type Role = 'bot' | 'user';

export type Department = 'reservations' | 'corporate' | 'duty_manager';

export interface TranscriptEvent {
  callId: string;
  /** Stable id of the line (one per user turn / agent reply). */
  id: string;
  role: Role;
  /** interim replaces the line text, final replaces it and closes the line. */
  kind: 'interim' | 'final' | 'interrupted';
  text?: string;
  ts: number;
}

export interface LeadInfo {
  callId: string;
  operationId?: string;
  name: string;
  phone?: string;
  email?: string;
  eventType: string;
  preferredDate?: string;
  headcount?: number;
  notes?: string;
  createdAt: number;
}

export interface TransferInfo {
  callId: string;
  department: Department;
  reason: string;
  target?: string;
  status:
    | 'requested'
    | 'transferring'
    | 'transferred'
    | 'web-demo'
    | 'simulated'
    | 'unavailable'
    | 'failed'
    | 'unknown';
  ts: number;
}

export interface TurnMetrics {
  /** Caller stopped speaking → agent audio started, in ms. */
  e2eMs?: number;
  eouMs?: number;
  llmTtftMs?: number;
  ttsTtfbMs?: number;
  /** LiveKit's own end-to-end figure (cascade only), measured from its end-of-speech estimate. */
  frameworkE2eMs?: number;
}

/** One of Le Mans's answers that a knowledge search considered for a question. */
export interface KnowledgeMatch {
  id: string;
  topic: string;
  q: string;
  a: string;
  /** Ranking score: similarity in meaning plus a small keyword bonus, or the keyword score alone. */
  score: number;
  /** given: in what Chloe received; earlier: given earlier in the call, so not sent again; unused: not picked. */
  status: 'given' | 'earlier' | 'unused';
}

/**
 * Something Chloe was handed while answering, shown beside the transcript (demo page and monitor).
 * card: the facts always in her prompt; note: Le Mans's answers found for the caller's words;
 * tool: a tool she called and what it returned; backend: GPT-Live's back-office reply she speaks from.
 */
export interface LookupEvent {
  callId: string;
  id: string;
  kind: 'card' | 'note' | 'tool' | 'backend';
  /** Tool name (kind tool). */
  tool?: string;
  /** What was looked up: the caller's words, or the tool's arguments. */
  query?: string;
  /** hybrid: meaning + keywords; keyword: keywords only (the embedding was slow or unavailable). */
  mode?: 'hybrid' | 'keyword';
  matches?: KnowledgeMatch[];
  /** Opening hours and menu text added to a note. */
  hours?: string;
  menu?: string;
  /** The exact text Chloe received. */
  text?: string;
  /** False when nothing new fitted, so nothing was sent to Chloe. */
  sent: boolean;
  /** How long the lookup took, in ms. */
  ms?: number;
  ts: number;
}

/** Best-effort call events the agent posts to the API. Leads have their own confirmed endpoint. */
export type AgentEvent =
  | { type: 'call-started'; callId: string; source: CallSource; callerNumber?: string; startedAt: number }
  | { type: 'call-ended'; callId: string; endedAt: number; reason?: string }
  | { type: 'transcript'; event: TranscriptEvent }
  | { type: 'transfer'; transfer: TransferInfo }
  | { type: 'metrics'; callId: string; metrics: TurnMetrics; ts: number }
  | { type: 'lookup'; lookup: LookupEvent };

/** What the monitor feed streams: the agent's events plus stored leads. */
export type MonitorEvent = AgentEvent | { type: 'lead-saved'; lead: LeadInfo };

/** Topic the agent publishes UI notices on (lead saved, transfer, lookups) for the web demo. */
export const NOTICE_TOPIC = 'lemans.notice';
