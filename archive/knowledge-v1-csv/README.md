# Knowledge base v1 (CSV, archived 2026-11-28)

This is the knowledge base Chloe used before the client's own knowledge base was imported.
It is kept so you can still read, compare or reuse it. **Chloe no longer reads these files.**

| File | What it held |
|---|---|
| `business-profile.csv` | Name, phone numbers, emails, address, weekly hours (taken from the website) |
| `intents-and-answers.csv` | 30 hand-written intents (KB001–KB030) with spoken answers |
| `packages-and-prices.csv` | Party and race package prices copied from the website |
| `activities-and-ages.csv` | Age, height and medical rules per activity |
| `booking-and-payments.csv` | Arrival time, deposits, refunds, waivers |
| `transfer-rules.csv` | Who to transfer to by intent |
| `open-questions.csv` | Open questions for LeMans (gates G1–G7) |
| `how-to-use.csv`, `call-archive-index.csv` | Admin metadata (never sent to the model) |
| `loader.ts.txt` | The v1 loader that pasted all CSVs into the system prompt on every call |

## Why it was replaced

- The client sent their own knowledge base (three Google Sheets: FAQ with 19 tabs, food menu,
  opening-hours calendar). The client's answers are now the source of truth.
- Several v1 facts contradict the client's answers, for example:
  - Arrival: v1 said "arrive strictly 45 minutes before your race"; the client says
    "the time that you book is your arrival time" (with a 10-minute buffer).
  - Hours: v1 had one fixed week (for example Monday 9:45am–5:30pm); the client's calendar
    has day-by-day hours (for example Monday and Tuesday closed during school terms).
  - Address: v1 said "11-55 Waterview Close"; the client's answer says "55 Waterview Close".
  - Medical questions: v1 sent callers to info@lemansgokarts.com.au; the client's answers use
    customerservice@lemansgokarts.com.au.
- Pasting every sheet into the prompt does not scale to the client's ~600 questions.

The new knowledge base lives in `knowledge/` (see `knowledge/README.md`).
The website package prices in `packages-and-prices.csv` were **not** carried over, because the
client's sheets do not include go-kart or party prices. They are listed as a gap in
`knowledge/REVIEW.md`.
