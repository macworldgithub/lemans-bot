# Knowledge base

Chloe answers from LeMans's own knowledge base: three Google Sheets that LeMans maintains.

| Sheet | What it holds |
|---|---|
| [Knowledge base](https://docs.google.com/spreadsheets/d/1vu8WHuriMxeVIZuxty84RQgnaJiWUaWl_JOGVF9OxxI/edit) | 19 tabs, ~820 questions with LeMans's answers (go karting, mini golf, VR, laser tag, arcade, food, corporate, kids parties, bucks, schools, venue, driver academy, bookings, payments, school holidays, deals, safety, vouchers) |
| [Food menu](https://docs.google.com/spreadsheets/d/1DLzTBZZZU2c4M0RWf4x_Ufhzg7csLo2Z/edit) | 30 items with prices and dietary labels, plus menu notes (last orders, gluten-free option, ordering) |
| [Opening hours](https://docs.google.com/spreadsheets/d/1o3z9FZwbVIZx6ophwrLKPvHml-1NsP6Sot_fJhgNYlE/edit) | One row per day, a tab per year. **Read only: LeMans asked that it is never edited.** |

The previous hand-written CSV knowledge base is kept in `archive/knowledge-v1-csv/`.

## Keeping it up to date

**Opening hours and menu update themselves.** The API re-reads those two sheets every hour
(`KB_AUTO_SYNC_MINUTES`, default 60; 0 turns it off). Only a sheet whose cells changed is rebuilt;
a failed download or data that does not validate keeps the last good version and is logged. So when
LeMans fills in the 2027 tab with real 2027 dates, Chloe starts quoting 2027 hours within the hour.

Today that tab is a copy of the 2026 tab (2026 dates), so Chloe tells callers 2027 hours are not
published yet. A year tab is read row by row: rows dated in another year are ignored (and compared with
that year's tab in `REVIEW.md`), and a row whose DAY names a different weekday from its date is never
quoted. If most rows have the wrong weekday (dates changed over copied rows, which would put Friday
hours on Saturdays), the whole tab waits until the days and hours are filled in. LeMans can fill 2027
a month at a time; the tests in `backend/test/knowledge.test.ts` cover each of these cases.

**Questions and answers are synced by a person**, because new answers are reviewed and need
phrasings and vectors:

```bash
npm run kb:sync              # download all three sheets, rebuild, add phrasings and vectors for new questions
npm run kb:sync -- hours     # opening hours only
```

Then read `knowledge/REVIEW.md` (regenerated on every build) and commit `knowledge/`. The next call
uses the new data: the agent reloads `knowledge/compiled/` when it changes, no restart needed.
A sync that finds nothing new changes no files.

`kb:sync` needs the sheets shared as "anyone with the link can view", and `OPENAI_API_KEY` in the root
`.env` for the phrasings and vectors of new questions (a few cents). Without the key, new questions are
still answered, through keyword search only.

Other commands (run from the repo root or `backend/`):

| Command | What it does | Network |
|---|---|---|
| `npm run kb:build` | Rebuild `compiled/` and `REVIEW.md` from the snapshots and `curation.json` | no |
| `npm run kb:expand` | Write caller phrasings for questions that have none (OpenAI `gpt-4.1-mini`, cached) | yes |
| `npm run kb:embed` | Embed new questions and phrasings for semantic search (cached) | yes |
| `npm run kb:eval` | Retrieval accuracy on `eval/queries.jsonl` (`-- --verbose` lists every miss) | only for new eval lines |

## What is in this folder

| Path | What | Edited by |
|---|---|---|
| `sources.json` | The three sheet IDs | people |
| `source/` | Every tab of every sheet as CSV (`kb:sync` writes it), so sheet changes show up as diffs | `kb:sync` |
| `curation.json` | Reviewed fixes on top of the sheets: realigned rows, typo and dictation fixes, answers filled in from other answers, answers held back, known conflicts and gaps | people |
| `core.md` | The short fact card Chloe always has (address, ages, prices, key rules), every line cited to a sheet question | people |
| `expansions.json` | Per question: five everyday caller phrasings, three concrete ones and keywords (`kb:expand`) | `kb:expand` |
| `compiled/` | What the agent reads: `faq.json`, `menu.json`, `hours.json`, `core.json`, `vectors.json` + `vectors.bin` | `kb:build`, `kb:embed` |
| `REVIEW.md` | Data-quality report for LeMans: misaligned rows, contradictions, unanswered questions, every answer that differs from the sheet and why | `kb:build` |
| `eval/queries.jsonl` | 842 caller-style test lines written independently of the knowledge base (plus their vectors) | people, `kb:eval` |

## How Chloe uses it

```
  every call                 core.md + the next 7 days of opening hours (1,173 tokens together)
                             → the system prompt (static, so the provider caches it)

  every caller turn          caller's words ──► hybrid search over ~820 questions × 9 phrasings
                                                 semantic: OpenAI embedding of the line (one ~150 ms call,
                                                           cached; keyword-only after 450 ms)
                                                 keyword:  BM25 with venue synonyms ("go carts", "putt putt")
                             + dates mentioned ──► calendar lines ("Saturday 26 December: 11am to 9pm (Boxing Day)")
                             + food words      ──► matching menu items with prices and dietary labels
                             = one note, usually 1–3 of LeMans's own answers (about 120 tokens on average)
```

| Pipeline | Where the note goes |
|---|---|
| cascade (Deepgram → OpenAI → ElevenLabs) | System message just before the caller's message, for that reply only (`Receptionist.llmNode`) |
| live (GPT-Live) | Silent context note appended while the caller is still talking (`appendThinking`); the back office can also `search_knowledge` |
| realtime | `search_knowledge` and `lookup_hours` tools |

Chloe is told to use the matching answer, keep its facts and numbers, and say it in short phone
sentences. If nothing matches she says which detail she cannot confirm and offers the email or team.

### Measured (842 independently written caller lines, `npm run kb:eval`)

| | Hybrid (default) | Keywords only (fallback) |
|---|---|---|
| Right answer shown to Chloe | 89.2% (92.3% when an equivalent answer from another tab counts, judged by `gpt-4.1`) | 45.3% |
| Right answer in the top 3 | 91.1% | 69.9% |
| Right answer ranked first | 70.1% | 50.1% |
| Small talk with nothing shown | 100% | 80% |
| Search time per line | about 5 ms + one embedding call | about 1 ms |

The vectors cover each question, its 5 everyday phrasings and 3 concrete ones (7,263 vectors, 1.9 MB as int8).
The concrete phrasings ("can the kids do go karts and laser tag at the same party") raised "shown" from 86.7% to
89.2%; also embedding the answers was tried and did not help.

### Old vs new answers, judged against LeMans's own answers

162 of the caller questions were answered by both the old prompt (all CSV sheets pasted in) and the new one
(fact card + note), with `gpt-4.1-mini`; `gpt-4.1` scored each reply against LeMans's answer to that question.
Full report with examples: [eval/compare-v1-v2.md](eval/compare-v1-v2.md).

| | Old | New |
|---|---|---|
| Reply gives LeMans's answer | 26.5% | 94.4% |
| Reply contradicts LeMans's answer | 28.4% | 1.2% |
| Generic deflection ("check the website") | 5.6% | 0% |

For example, asked whether a five-year-old can ride in a two-seater, the old bot said the karts are
single-seaters only; the new one describes the petrol and electric twin karts (passenger over 4, driver over 18).

In real GPT-Live voice calls (`npm run test:e2e`), Chloe answered from these notes: today's hours from
the calendar ("Saturday the 28th, open from 10 in the morning until 11 at night"), the realigned kart ages,
the client's party deposit rule without inventing a price, and the pregnancy rule in the client's words.

Prompt size, measured with OpenAI's token counts (system prompt of every request):

| | v1 (all CSVs pasted in) | Now |
|---|---|---|
| Cascade prompt | 7,400 tokens (6,323 of them knowledge) | 2,394 tokens (1,173 knowledge) + a ~120-token note per turn |
| GPT-Live voice prompt | 7,425 tokens | 2,493 tokens + notes as the caller asks |
| Questions covered | 30 hand-written intents | ~820 answers from LeMans, plus the menu and the calendar |

## How the sheets are cleaned (`curation.json`)

The client's answer column is the source of truth. A build applies only reviewed fixes, each
guarded by the text it expects to find:

- **Realignment** (`tabs.<tab>.shift`): in the Go Karting tab every answer from row 3 to 32 sits one row
  below its question (B2 holds the label "Ana's Answer"). The fix moves them back while B2 still says
  "Ana's Answer"; once LeMans fixes the tab, the realignment switches itself off.
- **Fixes** (`fixes`): typos, dictation errors ("RKS" for "arcade cards", "Lesseng" for "laser tag"),
  a phone number missing a digit, lists rewritten as spoken sentences. A fix applies only while the
  sheet answer still starts with its `expect` text, so a fix never overwrites a new answer from LeMans.
- **Derived answers**: questions without an answer, filled only from other answers in the sheet
  (listed in `REVIEW.md` for approval).
- **Held answers** (`kind: "hold"`): an answer that contradicts the others (Zero Latency head-office
  cancellation policy) is left out until LeMans confirms.

When the build prints a warning that a fix "changed", LeMans edited that answer: check the sheet,
then update or delete the fix.
