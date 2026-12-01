import { useEffect, useMemo, useState } from 'react';
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from 'recharts';
import { FileBarChart, Download, Loader2, AlertTriangle, Play, CalendarDays } from 'lucide-react';
import { useShopfloorStore } from '../context/shopfloorStore';
import { getApiUrl } from '../config';

type ReportKey = 'production-summary' | 'work-order-execution' | 'oee' | 'downtime' | 'quality-inspection' | 'material-vs-bom' | 'product-genealogy' | 'recipe-execution';

interface ReportDef {
  key: ReportKey; title: string; description: string; source: string;
  period: boolean; wo: 'none' | 'optional' | 'required'; equipment: boolean; shift: boolean; unverified: boolean;
}

const REPORTS: ReportDef[] = [
  { key: 'production-summary', title: 'Daily / Shift Production Summary', description: 'Good and scrap units by day, shift, work order and machine.', source: 'Work orders, production events', period: true, wo: 'optional', equipment: false, shift: true, unverified: true },
  { key: 'work-order-execution', title: 'Work Order Execution Report', description: 'One order end to end: status timeline, production, materials, quality, deviations.', source: 'Work orders, recipe operations', period: false, wo: 'required', equipment: false, shift: false, unverified: false },
  { key: 'oee', title: 'OEE Report', description: 'Availability, performance, quality and OEE per equipment.', source: 'Machine states, production counts', period: true, wo: 'none', equipment: true, shift: false, unverified: true },
  { key: 'downtime', title: 'Downtime Analysis', description: 'Downtime events, Pareto by reason, planned vs unplanned.', source: 'Equipment events, reason codes', period: true, wo: 'none', equipment: true, shift: false, unverified: false },
  { key: 'quality-inspection', title: 'Quality Inspection Report', description: 'Inspections, pass rate, rejection reasons and deviations.', source: 'Inspection results', period: true, wo: 'optional', equipment: false, shift: false, unverified: true },
  { key: 'material-vs-bom', title: 'Material Consumption vs BOM', description: 'Consumed quantities against the BOM for the units produced.', source: 'BOM, inventory transactions', period: true, wo: 'optional', equipment: false, shift: false, unverified: false },
  { key: 'product-genealogy', title: 'Product Genealogy Report', description: 'Units, component lots, suppliers and operations for an order.', source: 'Track & Trace records', period: false, wo: 'required', equipment: false, shift: false, unverified: false },
  { key: 'recipe-execution', title: 'Recipe Execution & Sign-off', description: 'Recipe steps executed, signatures and evidence checklist for an order.', source: 'Recipe steps, signatures', period: false, wo: 'required', equipment: false, shift: false, unverified: false },
];

const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const monthOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
const monthBounds = (m: string) => {
  const [y, mo] = m.split('-').map(Number);
  return { from: `${y}-${pad(mo)}-01`, to: ymd(new Date(y, mo, 0)) };
};

type Mode = 'daily' | 'monthly' | 'range';

export default function Reports() {
  const { token, user } = useShopfloorStore();
  const allowed = ['PRODUCTION_MANAGER', 'SUPERVISOR', 'QUALITY_ENGINEER', 'ADMIN'].includes(user?.role || '');
  const [key, setKey] = useState<ReportKey>('production-summary');
  const def = REPORTS.find((r) => r.key === key)!;

  const today = new Date();
  const [mode, setMode] = useState<Mode>('daily');
  const [day, setDay] = useState(ymd(today));
  const [month, setMonth] = useState(monthOf(today));
  const [from, setFrom] = useState(ymd(new Date(today.getFullYear(), today.getMonth(), 1)));
  const [to, setTo] = useState(ymd(today));
  const [workOrderId, setWorkOrderId] = useState('');
  const [woSearch, setWoSearch] = useState('');
  const [equipmentId, setEquipmentId] = useState('');
  const [shift, setShift] = useState('');
  const [includeUnverified, setIncludeUnverified] = useState(false);

  const [options, setOptions] = useState<{ workOrders: any[]; equipment: any[]; shifts: any[] }>({ workOrders: [], equipment: [], shifts: [] });
  const [result, setResult] = useState<any>(null);
  const [lastQuery, setLastQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!allowed) return;
    fetch(getApiUrl('/reports/options'), { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then(setOptions)
      .catch(() => setError('Could not load work orders and equipment for the selectors.'));
  }, [token, allowed]);

  const period = useMemo(() => {
    if (mode === 'daily') return { from: day, to: day };
    if (mode === 'monthly') return month ? monthBounds(month) : { from: '', to: '' };
    return { from, to };
  }, [mode, day, month, from, to]);

  const periodError = !def.period ? '' : !period.from || !period.to ? 'Choose the period' : period.to < period.from ? 'The end date is before the start date' : '';
  const woMissing = def.wo === 'required' && !workOrderId;
  const canRun = allowed && !periodError && !woMissing && !loading;

  const buildQuery = () => {
    const p = new URLSearchParams();
    if (def.period) { p.set('from', period.from); p.set('to', period.to); }
    if (def.wo !== 'none' && workOrderId) p.set('workOrderId', workOrderId);
    if (def.equipment && equipmentId) p.set('equipmentId', equipmentId);
    if (def.shift && shift) p.set('shift', shift);
    if (def.unverified && includeUnverified) p.set('includeUnverified', 'true');
    return p.toString();
  };

  const run = async () => {
    setLoading(true); setError(''); setResult(null);
    const query = buildQuery();
    try {
      const res = await fetch(getApiUrl(`/reports/${key}?${query}`), { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) {
        const e = await res.json().catch(() => null);
        throw new Error(Array.isArray(e?.message) ? e.message.join(', ') : e?.message || `Report failed (${res.status})`);
      }
      setResult(await res.json()); setLastQuery(query);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  const downloadPdf = async () => {
    setPdfBusy(true); setError('');
    try {
      const res = await fetch(getApiUrl(`/reports/${key}/pdf?${lastQuery}`), { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error(`PDF export failed (${res.status})`);
      const blob = await res.blob();
      const name = /filename=([^;]+)/.exec(res.headers.get('content-disposition') || '')?.[1] || `${key}.pdf`;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = name; a.click(); URL.revokeObjectURL(a.href);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setPdfBusy(false);
    }
  };

  const preset = (p: 'today' | 'yesterday' | 'thisMonth' | 'lastMonth') => {
    const t = new Date();
    if (p === 'today') { setMode('daily'); setDay(ymd(t)); }
    if (p === 'yesterday') { const y = new Date(t); y.setDate(t.getDate() - 1); setMode('daily'); setDay(ymd(y)); }
    if (p === 'thisMonth') { setMode('monthly'); setMonth(monthOf(t)); }
    if (p === 'lastMonth') { setMode('monthly'); setMonth(monthOf(new Date(t.getFullYear(), t.getMonth() - 1, 1))); }
  };

  const woList = options.workOrders.filter((w) => !woSearch || `${w.woNumber} ${w.productSku} ${w.productName}`.toLowerCase().includes(woSearch.toLowerCase()));
  const selectReport = (k: ReportKey) => { setKey(k); setResult(null); setError(''); };

  const inputCls = 'bg-white dark:bg-[#0D1B2A] border border-slate-300 dark:border-[#1F3A5C] rounded-lg p-2 text-xs text-slate-800 dark:text-white focus:outline-none focus:border-blue-500';
  const lbl = 'block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1';

  if (!allowed) {
    return <div className="p-6 text-sm text-slate-500">Reports are available to Production Managers, Supervisors, Quality Engineers and Admins.</div>;
  }

  return (
    <div className="space-y-4 font-sans">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-lg font-bold tracking-tight text-slate-900 dark:text-white flex items-center gap-2"><FileBarChart size={20} /> Reports</h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Select a report, choose the period and filters, then generate and export it as PDF.</p>
        </div>
        {user?.plantName && <span className="text-xs font-semibold px-2 py-1 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">🏭 {user.plantName}</span>}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-4 gap-4">
        {/* Report picker */}
        <div className="lg:col-span-1 space-y-2">
          {REPORTS.map((r) => (
            <button key={r.key} type="button" onClick={() => selectReport(r.key)}
              className={`w-full text-left p-3 rounded-xl border-2 transition cursor-pointer ${key === r.key ? 'border-[#174A7C] bg-[#174A7C]/5 dark:bg-[#174A7C]/20' : 'border-slate-200 dark:border-[#1F3A5C] hover:border-[#174A7C]/50 bg-white dark:bg-[#142A45]'}`}>
              <div className="text-xs font-bold text-slate-900 dark:text-white">{r.title}</div>
              <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">{r.description}</div>
              <div className="text-[10px] text-slate-400 mt-1">Source: {r.source}</div>
            </button>
          ))}
        </div>

        {/* Filters + result */}
        <div className="lg:col-span-3 space-y-4">
          <div className="bg-white dark:bg-[#142A45] border-2 border-[#174A7C]/25 dark:border-[#174A7C]/35 rounded-xl p-4 space-y-4">
            <div className="text-sm font-bold text-slate-900 dark:text-white">{def.title}</div>

            {def.period && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-4">
                  {(['daily', 'monthly', 'range'] as Mode[]).map((m) => (
                    <label key={m} className="flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                      <input type="radio" name="mode" checked={mode === m} onChange={() => setMode(m)} />
                      {m === 'daily' ? 'Daily' : m === 'monthly' ? 'Monthly' : 'Custom range (calendar)'}
                    </label>
                  ))}
                </div>
                <div className="flex flex-wrap items-end gap-3">
                  {mode === 'daily' && <div><label className={lbl}>Date</label><input type="date" className={inputCls} value={day} onChange={(e) => setDay(e.target.value)} /></div>}
                  {mode === 'monthly' && <div><label className={lbl}>Month</label><input type="month" className={inputCls} value={month} onChange={(e) => setMonth(e.target.value)} /></div>}
                  {mode === 'range' && (<>
                    <div><label className={lbl}>From</label><input type="date" className={inputCls} value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></div>
                    <div><label className={lbl}>To</label><input type="date" className={inputCls} value={to} min={from} onChange={(e) => setTo(e.target.value)} /></div>
                  </>)}
                  <div className="flex gap-1.5 flex-wrap">
                    {([['today', 'Today'], ['yesterday', 'Yesterday'], ['thisMonth', 'This month'], ['lastMonth', 'Last month']] as const).map(([p, label]) => (
                      <button key={p} type="button" onClick={() => preset(p)} className="px-2.5 py-1.5 text-[11px] font-bold border dark:border-[#1F3A5C] rounded-lg hover:bg-slate-100 dark:hover:bg-[#102237] text-slate-700 dark:text-slate-300 flex items-center gap-1"><CalendarDays size={11} />{label}</button>
                    ))}
                  </div>
                </div>
                {periodError && <div className="text-xs text-red-500">{periodError}</div>}
              </div>
            )}

            <div className="flex flex-wrap gap-4 items-end">
              {def.wo !== 'none' && (
                <div className="min-w-[16rem]">
                  <label className={lbl}>Work order / batch {def.wo === 'required' ? '(required)' : '(optional)'}</label>
                  <input className={`${inputCls} w-full mb-1`} placeholder="Search work order, product..." value={woSearch} onChange={(e) => setWoSearch(e.target.value)} />
                  <select className={`${inputCls} w-full`} value={workOrderId} onChange={(e) => setWorkOrderId(e.target.value)}>
                    <option value="">{def.wo === 'required' ? 'Select a work order...' : 'All work orders'}</option>
                    {woList.map((w) => <option key={w.id} value={w.id}>{w.woNumber} - {w.productSku || ''} - {w.status}</option>)}
                  </select>
                </div>
              )}
              {def.equipment && (
                <div className="min-w-[14rem]">
                  <label className={lbl}>Equipment</label>
                  <select className={`${inputCls} w-full`} value={equipmentId} onChange={(e) => setEquipmentId(e.target.value)}>
                    <option value="">All equipment</option>
                    {options.equipment.map((e) => <option key={e.id} value={e.id}>{e.code}{e.name && e.name !== e.code ? ` - ${e.name}` : ''}</option>)}
                  </select>
                </div>
              )}
              {def.shift && (
                <div>
                  <label className={lbl}>Shift</label>
                  <select className={inputCls} value={shift} onChange={(e) => setShift(e.target.value)}>
                    <option value="">All shifts</option>
                    {options.shifts.map((s) => <option key={s.name} value={s.name}>{s.name} ({s.startTime}-{s.endTime})</option>)}
                  </select>
                </div>
              )}
              {def.unverified && (
                <label className="flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-300 pb-2 cursor-pointer" title="By default only evidence-verified entries are reported">
                  <input type="checkbox" checked={includeUnverified} onChange={(e) => setIncludeUnverified(e.target.checked)} /> Include unverified entries
                </label>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button type="button" disabled={!canRun} onClick={run} className="flex items-center gap-2 px-4 py-2 rounded-lg bg-[#174A7C] hover:bg-[#1A548D] disabled:opacity-50 text-white text-xs font-bold">
                {loading ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />} Generate report
              </button>
              <button type="button" disabled={!result || pdfBusy} onClick={downloadPdf} className="flex items-center gap-2 px-4 py-2 rounded-lg border-2 border-[#174A7C] text-[#174A7C] dark:text-blue-300 dark:border-blue-400 hover:bg-[#174A7C]/10 disabled:opacity-40 text-xs font-bold">
                {pdfBusy ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} Download PDF
              </button>
              {woMissing && <span className="text-xs text-slate-500">Select a work order to continue.</span>}
            </div>
          </div>

          {error && <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-red-500 text-xs flex items-center gap-1.5"><AlertTriangle size={14} /> {error}</div>}
          {loading && <div className="flex items-center gap-2 text-xs text-slate-500"><Loader2 size={14} className="animate-spin" /> Generating...</div>}

          {result && <ReportView result={result} />}
        </div>
      </div>
    </div>
  );
}

function ReportView({ result }: { result: any }) {
  const gen = new Date(result.meta.generatedAt);
  return (
    <div className="space-y-4">
      <div className="bg-white dark:bg-[#142A45] border border-slate-200 dark:border-[#1F3A5C] rounded-xl p-4">
        <div className="flex justify-between flex-wrap gap-2">
          <div>
            <div className="text-sm font-bold text-slate-900 dark:text-white">{result.meta.title}</div>
            <div className="text-xs text-slate-500">{result.meta.plantName}{result.meta.organizationName ? ` | ${result.meta.organizationName}` : ''}</div>
            {result.meta.period && <div className="text-xs text-slate-500">Period: {result.meta.period.from === result.meta.period.to ? result.meta.period.from : `${result.meta.period.from} to ${result.meta.period.to}`} ({result.meta.period.timezone})</div>}
            {result.meta.filters.length > 0 && <div className="text-xs text-slate-500">{result.meta.filters.join(' | ')}</div>}
          </div>
          <div className="text-[11px] text-slate-400 text-right">
            <div>{result.meta.reportId}</div>
            <div>Generated by {result.meta.generatedBy}</div>
            <div>{gen.toLocaleString()}</div>
          </div>
        </div>
      </div>

      {result.kpis.length > 0 && (
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
          {result.kpis.map((k: any, i: number) => (
            <div key={i} className="rounded-xl border border-slate-200 dark:border-[#1F3A5C] bg-slate-50 dark:bg-[#102237] p-3">
              <div className="text-[10px] uppercase tracking-wider text-slate-500 font-bold">{k.label}</div>
              <div className="text-lg font-black text-slate-900 dark:text-white mt-0.5">{k.value}</div>
            </div>
          ))}
        </div>
      )}

      {result.chart && result.chart.data.length > 0 && (
        <div className="bg-white dark:bg-[#142A45] border border-slate-200 dark:border-[#1F3A5C] rounded-xl p-4">
          <div className="text-xs font-bold text-slate-700 dark:text-slate-200 mb-2">{result.chart.title}</div>
          <div style={{ width: '100%', height: 260 }}>
            <ResponsiveContainer>
              <BarChart data={result.chart.data}>
                <CartesianGrid strokeDasharray="3 3" stroke="#94a3b833" />
                <XAxis dataKey={result.chart.xKey} tick={{ fontSize: 10 }} />
                <YAxis tick={{ fontSize: 10 }} unit={result.chart.unit && result.chart.unit !== 'h' ? result.chart.unit : undefined} />
                <Tooltip />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                {result.chart.series.map((s: any, i: number) => <Bar key={s.key} dataKey={s.key} name={s.label} fill={['#174A7C', '#F5A623', '#059669', '#7C3AED'][i % 4]} />)}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      {result.sections.map((s: any, i: number) => (
        <div key={i} className="bg-white dark:bg-[#142A45] border border-slate-200 dark:border-[#1F3A5C] rounded-xl overflow-hidden">
          <div className="px-4 py-2 border-b dark:border-[#1F3A5C] bg-slate-50 dark:bg-[#102237]">
            <div className="text-xs font-bold text-slate-800 dark:text-white">{s.title} <span className="font-normal text-slate-400">({s.rows.length})</span></div>
            {s.note && <div className="text-[11px] text-amber-600">{s.note}</div>}
          </div>
          {s.rows.length === 0 ? (
            <div className="p-4 text-xs text-slate-500">No data for this selection.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="bg-slate-100 dark:bg-slate-900/50 text-[10px] uppercase text-slate-500">
                    {s.columns.map((c: any) => <th key={c.key} className={`p-2 whitespace-nowrap ${c.align === 'right' ? 'text-right' : ''}`}>{c.label}</th>)}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#1F3A5C]/60 text-slate-800 dark:text-slate-200">
                  {s.rows.map((row: any, ri: number) => (
                    <tr key={ri} className="hover:bg-slate-50 dark:hover:bg-[#102237]/60">
                      {s.columns.map((c: any) => <td key={c.key} className={`p-2 align-top ${c.align === 'right' ? 'text-right tabular-nums' : ''}`}>{String(row[c.key] ?? '')}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ))}

      {result.notes.length > 0 && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 text-[11px] text-slate-700 dark:text-slate-300 space-y-1">
          <div className="font-bold text-amber-700 dark:text-amber-400">Notes</div>
          {result.notes.map((n: string, i: number) => <div key={i}>- {n}</div>)}
        </div>
      )}
    </div>
  );
}
