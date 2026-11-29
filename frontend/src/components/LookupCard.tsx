import type { KnowledgeMatch, LookupEvent } from '../lib/transcript';

const TOOL_LABEL: Record<string, string> = {
  search_knowledge: 'Knowledge search',
  lookup_hours: 'Hours lookup',
  transfer_call: 'Transfer',
  save_lead: 'Callback details saved',
  record_request: 'Request noted',
  end_call: 'Hang up',
  prepare_link_sms: 'Text message draft',
  confirm_sms_readback: 'Text message read-back',
  cancel_link_sms: 'Text message cancelled',
  schedule_link_sms: 'Text message approved',
};

const STATUS: Record<KnowledgeMatch['status'], { label: string; cls: string }> = {
  given: { label: 'given', cls: 'border-emerald-400/40 bg-emerald-400/10 text-emerald-300' },
  earlier: { label: 'given earlier', cls: 'border-sky-400/30 bg-sky-400/10 text-sky-300' },
  unused: { label: 'not used', cls: 'border-white/10 bg-white/5 text-zinc-400' },
};

function title(l: LookupEvent): string {
  switch (l.kind) {
    case 'card':
      return "Always in Chloe's prompt";
    case 'note':
      return l.sent ? "Found in LeMans's answers" : "Searched LeMans's answers";
    case 'tool':
      return `Tool · ${TOOL_LABEL[l.tool ?? ''] ?? l.tool ?? 'unknown'}`;
    case 'backend':
      return 'Back-office answer';
  }
}

function details(l: LookupEvent): string {
  const parts: string[] = [];
  if (l.mode) parts.push(l.mode === 'hybrid' ? 'meaning + keywords' : 'keywords only');
  if (l.ms !== undefined && l.kind !== 'card') parts.push(`${l.ms} ms`);
  return parts.join(' · ');
}

/** What Chloe was handed for an answer, shown between the caller's words and her reply. */
export default function LookupCard({ lookup: l, stamp }: { lookup: LookupEvent; stamp: string }) {
  const sub = details(l);
  const knowledge = l.kind === 'note' || l.tool === 'search_knowledge';
  return (
    <div
      data-testid={`lookup-${l.kind}`}
      className="self-stretch rounded-lg border border-amber-300/20 bg-amber-300/[0.05] px-3 py-2 text-[0.8rem] leading-snug text-zinc-200"
    >
      <div className="mb-1 flex flex-wrap items-baseline gap-x-2 text-[0.64rem] tracking-[0.8px] text-amber-200/80 uppercase">
        <span className="font-semibold text-amber-200">{title(l)}</span>
        <span>{stamp}</span>
        {sub && <span className="tracking-normal text-zinc-400 normal-case">{sub}</span>}
      </div>

      {l.kind === 'card' && (
        <>
          <div className="text-zinc-400">Fact card and the next 7 days of hours. Chloe can answer from these without a lookup.</div>
          <Exact text={l.text} label="Show the card" />
        </>
      )}

      {knowledge && <KnowledgeBody l={l} />}

      {l.kind === 'tool' && !knowledge && (
        <>
          {l.query && (
            <div>
              <span className="text-zinc-400">Asked: </span>
              {l.query}
            </div>
          )}
          {l.text && (
            <div className="mt-0.5 whitespace-pre-wrap">
              <span className="text-zinc-400">Returned: </span>
              {l.text}
            </div>
          )}
        </>
      )}

      {l.kind === 'backend' && (
        <>
          <div className="whitespace-pre-wrap">{l.text}</div>
          <div className="mt-0.5 text-[0.7rem] text-zinc-500">GPT-Live's back-office model wrote this; Chloe says it in her own words.</div>
        </>
      )}
    </div>
  );
}

function KnowledgeBody({ l }: { l: LookupEvent }) {
  const matches = l.matches ?? [];
  const repeat = matches.some((m) => m.status === 'earlier') || Boolean(l.hours || l.menu);
  return (
    <>
      {l.query && <div className="text-zinc-400">for “{l.query}”</div>}
      {!l.sent && (
        <div className="mt-0.5 text-amber-100/90">
          {repeat
            ? 'Already given earlier in the call, so nothing new was sent.'
            : 'Nothing matched closely enough, so Chloe got no answer for this.'}
        </div>
      )}
      {matches.length > 0 && (
        <ul className="mt-1.5 flex flex-col gap-1.5">
          {matches.map((m) => (
            <Match key={m.id} m={m} />
          ))}
        </ul>
      )}
      {l.hours && (
        <div className="mt-1.5">
          <span className="text-zinc-400">Hours: </span>
          {l.hours.replace(/^Opening hours:\s*/, '')}
        </div>
      )}
      {l.menu && (
        <div className="mt-1 whitespace-pre-wrap">
          <span className="text-zinc-400">Menu: </span>
          {l.menu}
        </div>
      )}
      {l.sent && <Exact text={l.text} label="Exact text Chloe received" />}
    </>
  );
}

function Match({ m }: { m: KnowledgeMatch }) {
  const s = STATUS[m.status];
  const dim = m.status === 'unused';
  return (
    <li className={dim ? 'opacity-70' : ''}>
      <div className="flex items-baseline gap-2">
        <span className={`shrink-0 rounded border px-1.5 text-[0.6rem] tracking-[0.6px] uppercase ${s.cls}`}>{s.label}</span>
        <span className="font-medium text-zinc-100">{m.q}</span>
        <span className="ml-auto shrink-0 text-[0.68rem] text-zinc-500 tabular-nums" title="Match score">
          {m.score.toFixed(2)}
        </span>
      </div>
      <div className={`mt-0.5 text-zinc-300 ${dim ? 'line-clamp-2' : ''}`}>{m.a}</div>
      <div className="text-[0.66rem] text-zinc-500">{m.topic}</div>
    </li>
  );
}

function Exact({ text, label }: { text?: string; label: string }) {
  if (!text) return null;
  return (
    <details className="mt-1.5">
      <summary className="cursor-pointer text-[0.7rem] text-amber-200/70 select-none hover:text-amber-200">{label}</summary>
      <pre className="mt-1 max-h-60 overflow-auto rounded bg-black/30 p-2 font-mono text-[0.72rem] whitespace-pre-wrap text-zinc-300">
        {text}
      </pre>
    </details>
  );
}
