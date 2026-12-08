'use client';

import { useRef, useState } from 'react';
import { PageHeader } from '@/components/layout/PageHeader';
import { Card } from '@/components/ui/Card';
import { bff } from '@/lib/bff';
import { useAction, useData } from '@/lib/queries';

interface Src { id: string; title: string; excerpt: string }
interface Final { interactionId: string; answer?: string; citations: string[]; facts: { text: string; sourceId: string }[]; suggestions: string[]; sources: Src[]; refused?: boolean; degraded?: boolean; message?: string }
interface Msg { q: string; text: string; final?: Final; fb?: 'up' | 'down' }
interface Run { id: string; goal: string; status: string; cursor: number; plan: { steps: { tool: string; reason: string }[]; message?: string }; error: string | null; version: number; steps: { tool: string; status: string; output: unknown; error: string | null }[] }

function Agent() {
  const [goal, setGoal] = useState('Find low stock items and draft a purchase order for 5 units');
  const [run, setRun] = useState<Run | null>(null);
  const [err, setErr] = useState('');
  const call = async (path: string, body: unknown) => {
    setErr('');
    try { setRun((await bff<{ data: Run }>(path, { method: 'POST', body })).data); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Card title="Agent (plans, then asks your approval before changing anything)">
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void call('agent/runs', { goal }); }}>
        <input aria-label="Goal" className="flex-1 rounded border border-slate-300 px-2 py-1 text-sm" value={goal} onChange={(e) => setGoal(e.target.value)} />
        <button className="rounded bg-indigo-600 px-3 py-1.5 text-sm text-white">Plan</button>
      </form>
      {err && <p role="alert" className="mt-2 text-sm text-red-700">{err}</p>}
      {run && (
        <div className="mt-3 text-sm">
          <p>Status: <b>{run.status.replace(/_/g, ' ')}</b>{run.error ? ` — ${run.error}` : ''}</p>
          <ol className="ml-5 list-decimal">{run.plan.steps.map((s, i) => <li key={i}>{s.tool} — {s.reason} {run.steps.find((x) => x.tool === s.tool)?.status ? `(${run.steps.find((x) => x.tool === s.tool)?.status})` : ''}</li>)}</ol>
          {run.status === 'awaiting_approval' && (
            <p className="mt-2 space-x-3"><span>Approve the change “{run.plan.steps[run.cursor]?.tool}”?</span>
              <button className="text-green-700 underline" onClick={() => void call(`agent/runs/${run.id}/decision`, { decision: 'approve', version: run.version })}>Approve</button>
              <button className="text-red-700 underline" onClick={() => void call(`agent/runs/${run.id}/decision`, { decision: 'reject' })}>Reject</button></p>)}
        </div>)}
    </Card>
  );
}

export default function Assistant() {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const ctl = useRef<AbortController | null>(null);
  const conv = useRef<string | undefined>(undefined);
  const hist = useData<{ conversation_id: string; title: string }[]>('ai/conversations');
  const fb = useAction('POST');

  async function ask(question: string) {
    setBusy(true);
    setMsgs((m) => [...m, { q: question, text: '' }]);
    const idx = msgs.length;
    const patch = (f: (m: Msg) => Msg) => setMsgs((all) => all.map((m, i) => (i === idx ? f(m) : m)));
    ctl.current = new AbortController();
    try {
      const res = await fetch('/api/bff/ai/ask', { method: 'POST', signal: ctl.current.signal, headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify({ question, conversationId: conv.current }) });
      if (!res.ok || !res.body) { const j = await res.json().catch(() => null); patch((m) => ({ ...m, text: j?.error?.message ?? 'The assistant is unavailable. The rest of the ERP still works.' })); return; }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() ?? '';
        for (const p of parts) {
          const ev = /event: (\w+)/.exec(p)?.[1];
          const data = JSON.parse(/data: (.*)/s.exec(p)?.[1] ?? 'null');
          if (ev === 'meta') conv.current = data.conversationId;
          if (ev === 'token') patch((m) => ({ ...m, text: m.text + data.text }));
          if (ev === 'done') patch((m) => ({ ...m, final: data }));
          if (ev === 'degraded') patch((m) => ({ ...m, text: data.message, final: { ...data, citations: [], facts: [], suggestions: [] } }));
        }
      }
    } catch (e) {
      if ((e as Error).name === 'AbortError') patch((m) => ({ ...m, text: `${m.text} (cancelled)` }));
    } finally { setBusy(false); void hist.refetch(); }
  }

  return (
    <div className="space-y-4">
      <PageHeader title="AI assistant" description="Answers only from records you are allowed to see, with sources. Generated suggestions are labelled and never executed." />
      <Card>
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (q.trim().length > 2) { void ask(q); setQ(''); } }}>
          <input aria-label="Question" className="flex-1 rounded border border-slate-300 px-2 py-1 text-sm" placeholder="e.g. Which vendor supplies laptops and what are its payment terms?" value={q} onChange={(e) => setQ(e.target.value)} />
          <button disabled={busy} className="rounded bg-indigo-600 px-3 py-1.5 text-sm text-white disabled:opacity-60">Ask</button>
          {busy && <button type="button" className="rounded border px-3 py-1.5 text-sm" onClick={() => ctl.current?.abort()}>Cancel</button>}
        </form>
        <div className="mt-4 space-y-4" aria-live="polite">
          {msgs.map((m, i) => (
            <div key={i} className="text-sm">
              <p className="font-medium">You: {m.q}</p>
              <p className="whitespace-pre-wrap">{m.text || '…'}</p>
              {m.final && (
                <div className="mt-1 space-y-1">
                  {m.final.facts.length > 0 && <p className="text-xs text-green-800">✔ Verified from records: {m.final.facts.length} fact(s)</p>}
                  {m.final.suggestions.map((s) => <p key={s} className="text-xs text-amber-800">⚠ {s}</p>)}
                  {m.final.sources?.length > 0 && <details className="text-xs"><summary>Sources ({m.final.sources.length})</summary><ul className="ml-4 list-disc">{m.final.sources.map((s, n) => <li key={s.id}>[{m.final?.citations.indexOf(s.id) !== undefined && m.final.citations.indexOf(s.id) >= 0 ? m.final.citations.indexOf(s.id) + 1 : '·'}] {s.title}</li>)}</ul></details>}
                  <p className="text-xs">Helpful? {(['up', 'down'] as const).map((r) => <button key={r} className={`mr-2 underline ${m.fb === r ? 'font-bold' : ''}`} onClick={() => { setMsgs((all) => all.map((x, j) => (j === i ? { ...x, fb: r } : x))); fb.mutate({ path: `ai/interactions/${m.final?.interactionId}/feedback`, body: { rating: r, correction: r === 'down' ? (window.prompt('What should the answer be? (optional)') ?? undefined) : undefined } }); }}>{r === 'up' ? '👍' : '👎'}</button>)}</p>
                </div>)}
            </div>))}
        </div>
      </Card>
      <Agent />
      {hist.data && hist.data.length > 0 && <Card title="Recent conversations"><ul className="text-sm">{hist.data.map((c) => <li key={c.conversation_id}>{c.title}</li>)}</ul></Card>}
    </div>
  );
}
