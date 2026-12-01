import { useEffect, useMemo, useState } from 'react';
import { Plus, Trash2, Save, RotateCcw, Loader2, Clock, AlertTriangle } from 'lucide-react';
import { getApiUrl } from '../config';
import { toast } from '../context/toastStore';

interface ShiftRow { name: string; startTime: string; endTime: string; isActive: boolean }

const DEFAULTS: ShiftRow[] = [
  { name: 'Shift A', startTime: '06:00', endTime: '14:00', isActive: true },
  { name: 'Shift B', startTime: '14:00', endTime: '22:00', isActive: true },
  { name: 'Shift C', startTime: '22:00', endTime: '06:00', isActive: true },
];

const toMin = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const durMin = (s: ShiftRow) => { const a = toMin(s.startTime), b = toMin(s.endTime); return b > a ? b - a : 1440 - a + b; };

/** Same rules as the server, so problems show before saving. */
function problems(shifts: ShiftRow[]): string[] {
  const out: string[] = [];
  if (shifts.length < 1) out.push('Add at least one shift');
  const names = new Set<string>();
  shifts.forEach((s, i) => {
    if (!s.name.trim()) out.push(`Shift ${i + 1} needs a name`);
    if (names.has(s.name.trim().toLowerCase())) out.push(`Duplicate name "${s.name}"`);
    names.add(s.name.trim().toLowerCase());
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.startTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.endTime)) out.push(`"${s.name}": set a valid start and end time`);
    else if (s.startTime === s.endTime) out.push(`"${s.name}": start and end cannot be the same`);
  });
  if (shifts.length && !shifts.some((s) => s.isActive)) out.push('At least one shift must be active');
  const used = new Array(1440).fill('');
  for (const s of shifts.filter((x) => x.isActive && /^\d\d:\d\d$/.test(x.startTime) && /^\d\d:\d\d$/.test(x.endTime) && x.startTime !== x.endTime)) {
    const a = toMin(s.startTime), len = durMin(s);
    for (let k = 0; k < len; k++) {
      const idx = (a + k) % 1440;
      if (used[idx] && used[idx] !== s.name) { out.push(`"${used[idx]}" and "${s.name}" overlap`); break; }
      used[idx] = s.name;
    }
  }
  return [...new Set(out)];
}

export default function ShiftSettings({ token }: { token: string | null }) {
  const [shifts, setShifts] = useState<ShiftRow[]>([]);
  const [meta, setMeta] = useState<{ plantName?: string; timezone?: string; isDefault?: boolean }>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState('');
  const [original, setOriginal] = useState('');

  const load = async () => {
    setLoading(true);
    try {
      const res = await fetch(getApiUrl('/shifts'), { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error(`Could not load shifts (${res.status})`);
      const d = await res.json();
      const rows: ShiftRow[] = d.shifts.map((s: any) => ({ name: s.name, startTime: s.startTime, endTime: s.endTime, isActive: s.isActive }));
      setShifts(rows); setOriginal(JSON.stringify(rows));
      setMeta({ plantName: d.plantName, timezone: d.timezone, isDefault: d.isDefault });
    } catch (e: any) {
      setServerError(e.message);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [token]);

  const errs = useMemo(() => problems(shifts), [shifts]);
  const activeHours = useMemo(() => shifts.filter((s) => s.isActive && errs.length === 0).reduce((n, s) => n + durMin(s), 0) / 60, [shifts, errs]);
  const dirty = JSON.stringify(shifts) !== original || !!meta.isDefault;

  const update = (i: number, patch: Partial<ShiftRow>) => setShifts((p) => p.map((s, idx) => (idx === i ? { ...s, ...patch } : s)));

  const save = async () => {
    setServerError('');
    if (errs.length) return;
    setSaving(true);
    try {
      const res = await fetch(getApiUrl('/shifts'), {
        method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ shifts: shifts.map((s) => ({ ...s, name: s.name.trim() })) }),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => null);
        throw new Error(Array.isArray(e?.message) ? e.message.join(', ') : e?.message || `Save failed (${res.status})`);
      }
      toast.success('Shift settings saved');
      await load();
    } catch (e: any) {
      setServerError(e.message);
    } finally {
      setSaving(false);
    }
  };

  const input = 'bg-white dark:bg-slate-950 border dark:border-slate-800 rounded p-2 text-xs text-slate-800 dark:text-white focus:outline-none focus:border-blue-500';

  if (loading) return <div className="flex items-center gap-2 text-xs text-slate-500"><Loader2 size={14} className="animate-spin" /> Loading shift settings...</div>;

  return (
    <div className="space-y-5 text-left font-sans">
      <div className="border-b dark:border-slate-700/50 pb-4">
        <h3 className="text-lg font-bold dark:text-white flex items-center gap-2"><Clock className="text-blue-500" size={20} /> Shift Settings</h3>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
          Shifts for <b>{meta.plantName}</b> (time zone {meta.timezone}). Reports use these for the shift column and for OEE planned production time: only active shift hours count as planned time.
        </p>
        {meta.isDefault && <p className="text-xs text-amber-600 mt-1">No custom shifts saved yet; the default three 8-hour shifts are in use. Save to make them this plant's own.</p>}
      </div>

      <div className="space-y-2">
        <div className="grid grid-cols-12 gap-2 text-[10px] font-bold uppercase tracking-wider text-slate-500 px-1">
          <div className="col-span-3">Shift name</div><div className="col-span-2">Start</div><div className="col-span-2">End</div><div className="col-span-2">Length</div><div className="col-span-2">Active</div><div className="col-span-1" />
        </div>
        {shifts.map((s, i) => (
          <div key={i} className="grid grid-cols-12 gap-2 items-center rounded-lg border dark:border-slate-800 p-2">
            <input className={`${input} col-span-3`} value={s.name} maxLength={50} onChange={(e) => update(i, { name: e.target.value })} />
            <input type="time" className={`${input} col-span-2`} value={s.startTime} onChange={(e) => update(i, { startTime: e.target.value })} />
            <input type="time" className={`${input} col-span-2`} value={s.endTime} onChange={(e) => update(i, { endTime: e.target.value })} />
            <div className="col-span-2 text-xs text-slate-600 dark:text-slate-300">
              {s.startTime && s.endTime && s.startTime !== s.endTime ? `${(durMin(s) / 60).toFixed(2).replace(/\.?0+$/, '')} h${toMin(s.endTime) <= toMin(s.startTime) ? ' (ends next day)' : ''}` : '-'}
            </div>
            <label className="col-span-2 flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
              <input type="checkbox" checked={s.isActive} onChange={(e) => update(i, { isActive: e.target.checked })} /> {s.isActive ? 'Active' : 'Inactive'}
            </label>
            <button type="button" title="Remove shift" onClick={() => setShifts((p) => p.filter((_, idx) => idx !== i))} className="col-span-1 justify-self-end p-1 text-red-400 hover:text-red-600"><Trash2 size={15} /></button>
          </div>
        ))}
      </div>

      {errs.length > 0 && (
        <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-red-500 text-xs space-y-1">
          {errs.map((e, i) => <div key={i} className="flex items-center gap-1.5"><AlertTriangle size={13} /> {e}</div>)}
        </div>
      )}
      {serverError && <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-red-500 text-xs flex items-center gap-1.5"><AlertTriangle size={13} /> {serverError}</div>}

      <div className="text-xs text-slate-500">
        {errs.length === 0 && <>Planned production time per day: <b>{activeHours.toFixed(2).replace(/\.?0+$/, '')} h</b>{activeHours < 24 && ' (time outside active shifts is not counted as planned production)'}.</>}
      </div>

      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={shifts.length >= 6} onClick={() => setShifts((p) => [...p, { name: `Shift ${p.length + 1}`, startTime: '08:00', endTime: '16:00', isActive: true }])} className="flex items-center gap-1 px-3 py-1.5 text-xs font-bold border dark:border-slate-700 rounded hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"><Plus size={13} /> Add shift</button>
        <button type="button" onClick={() => setShifts(DEFAULTS.map((d) => ({ ...d })))} className="flex items-center gap-1 px-3 py-1.5 text-xs font-bold border dark:border-slate-700 rounded hover:bg-slate-100 dark:hover:bg-slate-800"><RotateCcw size={13} /> Use default 3 x 8 h</button>
        <button type="button" disabled={saving || errs.length > 0 || !dirty} onClick={save} className="ml-auto flex items-center gap-1 px-4 py-1.5 text-xs font-bold bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded"><Save size={13} /> {saving ? 'Saving...' : 'Save shifts'}</button>
      </div>
    </div>
  );
}
