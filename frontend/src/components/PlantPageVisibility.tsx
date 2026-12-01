import React, { useEffect, useState } from 'react';
import { ChevronDown, Eye, EyeOff, Factory, Loader2, RefreshCw, Search } from 'lucide-react';
import { useShopfloorStore } from '../context/shopfloorStore';
import { getApiUrl } from '../config';
import { PAGES, PageVisibility, parseVisibility } from '../utils/pageRegistry';

interface VisibilityPlant { id: string; name: string; code: string }
export default function PlantPageVisibility({ plants }: { plants: VisibilityPlant[] }) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState('');
  const [saving, setSaving] = useState(false);
  const plantId = plants.some(plant => plant.id === selected) ? selected : plants[0]?.id || '';
  return <section className="border-2 border-[#174A7C]/25 dark:border-[#174A7C]/35 rounded-xl overflow-hidden bg-slate-50/50 dark:bg-[#102237]/40">
    <button type="button" disabled={saving} aria-expanded={open} aria-controls="plant-page-visibility" onClick={() => setOpen(!open)}
      className="w-full flex items-center justify-between gap-3 p-3 text-left hover:bg-slate-100/70 dark:hover:bg-[#102237]/80 transition">
      <span className="flex items-center gap-2.5">
        <span className="w-8 h-8 rounded-lg bg-blue-500/10 text-blue-600 dark:text-blue-400 flex items-center justify-center"><Eye size={17} /></span>
        <span><span className="block text-sm font-bold text-slate-900 dark:text-white uppercase tracking-wider">Page Visibility</span>
          <span className="block text-xs text-slate-500 dark:text-slate-400 mt-0.5">Choose which pages users can open at each plant</span></span>
      </span>
      <ChevronDown size={16} className={`shrink-0 text-slate-400 transition-transform ${open ? '' : '-rotate-90'}`} />
    </button>
    {open && <div id="plant-page-visibility" className="p-3 border-t border-slate-200/60 dark:border-[#1F3A5C]/60 space-y-3">
      {plants.length === 0 ? <p className="p-4 text-sm text-slate-500">Add a plant to configure its pages.</p> : <>
        <div className="flex flex-col sm:flex-row sm:items-center gap-3 bg-white dark:bg-[#102237] p-3 rounded-lg border border-slate-200 dark:border-[#1F3A5C]">
          <label htmlFor="visibility-plant" className="flex items-center gap-2 text-sm font-semibold text-slate-700 dark:text-slate-300"><Factory size={16} />Plant</label>
          <select id="visibility-plant" value={plantId} disabled={saving} onChange={event => setSelected(event.target.value)}
            className="min-w-0 flex-1 bg-slate-50 dark:bg-[#142A45] border border-slate-200 dark:border-[#1F3A5C] text-sm rounded-lg px-3 py-2 text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50">
            {plants.map(plant => <option key={plant.id} value={plant.id}>{plant.name} ({plant.code})</option>)}
          </select>
        </div>
        <PlantVisibilityEditor key={plantId} plantId={plantId} onSaving={setSaving} />
      </>}
    </div>}
  </section>;
}

function PlantVisibilityEditor({ plantId, onSaving }: { plantId: string; onSaving: (saving: boolean) => void }) {
  const token = useShopfloorStore(state => state.token);
  const [pages, setPages] = useState<PageVisibility | null>(null);
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [query, setQuery] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setPages(null); setError('');
    (async () => {
      try {
        const response = await fetch(getApiUrl(`/enterprise/plants/${plantId}/page-visibility`), {
          headers: { Authorization: `Bearer ${token}` }, signal: controller.signal, cache: 'no-store',
        });
        if (!response.ok) throw new Error();
        const data = parseVisibility(await response.json(), plantId);
        if (!controller.signal.aborted) setPages(data);
      } catch {
        if (!controller.signal.aborted) setError('Unable to load page settings. Please retry.');
      }
    })();
    return () => controller.abort();
  }, [plantId, token, retry]);
  useEffect(() => () => onSaving(false), [onSaving]);

  async function toggle(pageKey: string) {
    if (!pages || pending) return;
    const previous = pages;
    const visible = !pages[pageKey];
    setPending(pageKey); onSaving(true); setError(''); setMessage('');
    setPages({ ...pages, [pageKey]: visible });
    try {
      const response = await fetch(getApiUrl(`/enterprise/plants/${plantId}/page-visibility`), {
        method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pageKey, visible }),
      });
      if (!response.ok) throw new Error();
      setPages(parseVisibility(await response.json(), plantId));
      setMessage(`${PAGES.find(page => page.key === pageKey)?.label}: ${visible ? 'SHOW' : 'HIDE'} saved.`);
    } catch {
      setPages(previous);
      setError('Unable to confirm the change. The previous setting is displayed; refresh to check the saved state.');
    } finally {
      setPending(''); onSaving(false);
    }
  }
  const filtered = PAGES.filter(page => `${page.label} ${page.group}`.toLowerCase().includes(query.toLowerCase()));
  return <div className="space-y-3">
    <p className="text-sm text-slate-600 dark:text-slate-300">HIDE removes the page from navigation and blocks direct page links for this plant. Existing role permissions still apply.</p>
    {error && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-lg bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300 text-sm">
      <span>{error}</span><button type="button" disabled={!!pending} onClick={() => { setMessage(''); setRetry(value => value + 1); }} className="inline-flex items-center gap-1 font-semibold underline"><RefreshCw size={14} />Retry</button>
    </div>}
    <div role="status" aria-live="polite" className="text-sm text-emerald-700 dark:text-emerald-400">{pending ? 'Saving page visibility…' : message}</div>
    {!pages && !error && <p role="status" className="flex items-center gap-2 text-sm text-slate-500"><Loader2 size={16} className="animate-spin" />Loading page settings…</p>}
    {pages && <>
      <div className="flex flex-col sm:flex-row sm:items-center gap-3">
        <div className="relative flex-1"><Search size={16} className="absolute left-3 top-3 text-slate-400" /><input aria-label="Search pages" placeholder="Search pages…" value={query} onChange={event => setQuery(event.target.value)}
          className="w-full pl-9 pr-3 py-2 rounded-lg border border-slate-200 dark:border-[#1F3A5C] bg-white dark:bg-[#142A45] text-sm text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-500" /></div>
        <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">{PAGES.filter(page => pages[page.key]).length} of {PAGES.length} pages shown</span>
      </div>
      {Array.from(new Set(filtered.map(page => page.group))).map(group => <div key={group} className="rounded-lg border border-slate-200 dark:border-[#1F3A5C] overflow-hidden">
        <h5 className="px-3 py-2 bg-slate-100 dark:bg-[#102237] text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">{group}</h5>
        <div className="divide-y divide-slate-100 dark:divide-[#1F3A5C]">
          {filtered.filter(page => page.group === group).map(page => <div key={page.key} className="flex items-center justify-between gap-3 px-3 py-2.5 bg-white dark:bg-[#142A45]">
            <span className="text-sm font-medium text-slate-800 dark:text-slate-200">{page.label}</span>
            <button type="button" role="switch" aria-checked={pages[page.key]} aria-label={`${page.label} visibility`} disabled={!!pending}
              title={`${pages[page.key] ? 'Hide' : 'Show'} ${page.label}`} onClick={() => toggle(page.key)}
              className={`shrink-0 inline-flex min-w-[96px] items-center justify-center gap-2 px-3 py-2 rounded-lg border text-xs font-bold transition focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 disabled:opacity-50 ${pages[page.key] ? 'bg-[#174A7C] border-[#174A7C] text-white hover:bg-[#142A45]' : 'bg-slate-100 dark:bg-[#102237] border-slate-300 dark:border-[#1F3A5C] text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-[#1F3A5C]'}`}>
              {pending === page.key ? <Loader2 size={14} className="animate-spin" /> : pages[page.key] ? <Eye size={14} /> : <EyeOff size={14} />}{pages[page.key] ? 'SHOW' : 'HIDE'}
            </button>
          </div>)}
        </div>
      </div>)}
      {!filtered.length && <p className="p-4 text-sm text-slate-500 text-center">No pages match your search.</p>}
    </>}
  </div>;
}
