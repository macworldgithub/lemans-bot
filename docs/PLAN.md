# LeMans Voice Agent — Build Plan

## Architecture (decided 2026-10-26)

```
Caller ─PSTN─▶ Bicom PBXware ──SIP trunk──▶ LiveKit SIP ─┐          (phase 2)
Browser demo (React) ──WebRTC──────────────▶ LiveKit Server (room per call)
                                                          │
                     Agent worker (Node, @livekit/agents) ◀┘
                       STT  Deepgram nova-3 (en-AU)
                       LLM  OpenAI gpt-4.1-mini (fact card in the prompt + per-turn knowledge notes)
                       TTS  ElevenLabs Flash v2.5
                       VAD  Silero (local) · turn detector v1-mini (local)
                       tools: save_lead · transfer_call · end_call
                                                          │ HTTP (shared secret)
Express API ◀─────────────────────────────────────────────┘
  /api/token            browser joins a room, agent dispatched by name
  /api/monitor/stream   SSE live feed of every call (monitor page)
  /internal/events      agent → API call events
  MongoDB               calls, transcripts, leads
```

Why LiveKit Agents (Node): official Node SDK with OpenAI, Deepgram and ElevenLabs plugins, turn
detection, interruption handling, SIP and transfers built in. Replaces the old Asterisk ARI + RTP
bridge, whose hand-written audio handling was the main source of bugs.

## Measured (laptop in Pakistan, local LiveKit, 2026-10-26)

| | Cascade (default) | Realtime |
|---|---|---|
| Caller stops → Chloe speaks | 1.4 – 2.3 s | 0.45 – 1.2 s |
| Breakdown (cascade) | end-of-turn wait ~0.55 s, OpenAI first token 0.7 – 1.5 s, ElevenLabs first audio ~0.3 s | — |
| Voice | ElevenLabs (Chloe) | OpenAI `marin` |
| Behaviour tests | 7/7 | not run (text tests use the cascade LLM) |

### Three pipelines compared (2026-10-26, same laptop, 8 voice tests each)

| | Cascade | Realtime (`gpt-realtime-2.1`) | GPT-Live (`gpt-live-1`) |
|---|---|---|---|
| Voice tests passed | 8/8 | 8/8 | 8/8 |
| Caller stops → Chloe speaks (median / p90) | ~1.4–2.3 s | 1.23 / 1.60 s | 1.39 / 1.81 s |
| Voice | ElevenLabs | OpenAI `marin` | OpenAI `marin` (12 GPT-Live voices + custom) |
| Exact fixed greeting | Yes (TTS) | Requested | Requested, retried if ignored |
| Tools | Direct | Direct | Delegated to backend model (`gpt-5.6-luna`) |
| Hang-up reliability | Tool | Tool | Tool + "call finished?" guard (needed on most calls) |
| Text behaviour tests | 7/7 | — | Not supported by LiveKit for duplex models |
| Cost | per token + Deepgram + ElevenLabs | per audio token | $0.05/min + backend tokens |

Latency includes the end-of-turn wait; GPT-Live's figure includes turns where it delegated a tool.
Behaviour notes from the test calls: GPT-Live sounds the most natural and handles interruptions well;
it transferred a corporate caller after hours where realtime correctly offered a callback instead.

OpenAI first-token time is mostly network distance from this laptop (TLS handshake 0.3 s, Deepgram
1.1 s). A server in the US or Australia should cut the cascade figure substantially.

## Done

### Phase 1 — Web demo end to end
- [x] Research frameworks, pick LiveKit Agents (Node)
- [x] LiveKit server running locally (`npm run dev` starts everything)
- [x] Backend: config validation, Express API, MongoDB persistence
- [x] Knowledge base loader (CSV → prompt), loaded per call
- [x] Agent: both pipelines, fixed greeting, tools, transcript + latency reporting
- [x] Tools: save_lead, transfer_call (SIP REFER on phone, notice on web), end_call (speaks goodbye)
- [x] Dead air: "Are you still there?" after 15 s, hang up 12 s later
- [x] Frontend: LiveKit client on demo page, agent-join timeout, monitor via SSE
- [x] Tests: 23 unit, 7 LLM-judged behaviour, 8 voice calls in a real browser (fake microphone)
- [x] Third pipeline: OpenAI GPT-Live (`AGENT_PIPELINE=live`) with greeting retry, hang-up guard,
      delegation logging; all 8 voice tests pass on cascade, realtime and GPT-Live

### Knowledge base v2 — LeMans's own sheets (2026-11-28)
- [x] Old CSV knowledge base archived in `archive/knowledge-v1-csv/`
- [x] `npm run kb:sync` imports all three client sheets (every tab) into diffable CSV snapshots
- [x] Reviewed curation on top of the sheets: realigned Go Karting rows, dictation and typo fixes,
      derived answers, held contradictions; `knowledge/REVIEW.md` lists all of it for LeMans
- [x] Opening hours from the client's day-by-day calendar (prompt shows the next 7 days; any date on request)
- [x] Food menu with prices and dietary labels
- [x] Hybrid retrieval (OpenAI embeddings + BM25 with venue synonyms) per caller turn, injected for cascade,
      streamed as silent notes for GPT-Live, `search_knowledge` tool for realtime and the GPT-Live back office
- [x] Eval: 842 independently written caller lines; right answer shown 89.2% (92.3% counting equivalent
      answers, judged by gpt-4.1), small talk 100% clean; keyword-only fallback 45.3%
- [x] Prompt 7,400 → 2,394 tokens (cascade) and 7,425 → 2,493 (GPT-Live), plus a ~120-token note per turn
- [x] Answer quality vs the old system on 162 caller questions, judged against LeMans's own answers:
      gives the client's answer 26.5% → 94.4%, contradicts it 28.4% → 1.2% (`knowledge/eval/compare-v1-v2.md`)
- [x] Agent behaviour tests: 20/20 (the previous suite was 10/12: hours and the after-hours callback failed)
- [x] Real voice calls on GPT-Live (`npm run test:e2e`, local stack): all 8 pass (hours, monitor, silence,
      kids party price, corporate, pregnant caller, callback lead, barge-in)
- [x] Transfer guard for GPT-Live: in 7 of 15 corporate test calls the voice model agreed to put the caller
      through ("Sure, one moment.") but never delegated the transfer. The agent now runs the same
      policy-checked transfer itself when the back office stays quiet (`transfer-promise.ts`); with it, 7 of 7
      corporate calls reached a transfer (4 of them through the guard) and it never fired in other scenarios
- [x] Opening hours and menu re-synced hourly by the API (`KB_AUTO_SYNC_MINUTES`); 2027 hours appear
      automatically once LeMans fills the 2027 tab with 2027 dates (tested, also a month at a time). Rows
      whose DAY names a different weekday from the date are never quoted, so dates changed over copied
      rows cannot put Friday hours on Saturdays. Today the tab still holds 2026 dates (`knowledge/REVIEW.md`)

## To do

### Phase 2 — Phone line
- [ ] LiveKit SIP service (needs Linux/Docker + Redis + public IP)
- [ ] PBXware trunk 13 → LiveKit SIP inbound trunk, dispatch rule → `lemans-receptionist`
- [ ] Transfer targets per Transfer rules sheet (numbers still "TO FILL")
- [ ] Confirm PBXware accepts SIP REFER (cold transfer) from LiveKit
- [ ] Noise cancellation for phone audio (Krisp/BVC is LiveKit Cloud only)

### Phase 3 — Production
- [ ] Choose LiveKit Cloud or self-hosted VPS
- [ ] Docker Compose: livekit, sip, redis, api, agent; TLS; secrets
- [ ] Auth on monitor page and `/api/calls` / `/api/leads` (transcripts are personal data)
- [ ] ActiveCampaign sync for leads (needs API key + list/tags — Open question Q6)
- [ ] Call recording (Egress), alerting on agent errors

## Open questions for LeMans
Knowledge content: see `knowledge/REVIEW.md` (contradictions, unanswered questions, 2027 hours, prices).
Integration: Q2 transfer numbers · Q6 ActiveCampaign (from the v1 list in `archive/knowledge-v1-csv/open-questions.csv`).
