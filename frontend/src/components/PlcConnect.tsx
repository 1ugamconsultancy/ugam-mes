import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Plug, Plus, RefreshCw, Pencil, Trash2, Play, Pause, Activity, Server, AlertTriangle, CheckCircle2, XCircle, Loader2, X, Save, Search, FlaskConical } from 'lucide-react';
import { getApiUrl } from '../config';
import { toast } from '../context/toastStore';

interface Field { key: string; label: string; type: 'text' | 'number' | 'select' | 'checkbox'; required?: boolean; default?: any; options?: { value: string; label: string }[]; help?: string; min?: number; max?: number }
interface ProtocolDef { protocol: string; label: string; description: string; defaultPort: number | null; needsNetwork: boolean; fields: Field[]; addressHelp: string }
interface Meta { protocols: ProtocolDef[]; dataTypes: string[]; waveforms: string[]; mesParameters: string[]; limits: any; deployment: { appMode: string; physicalConnectionsEnabled: boolean } }
interface LiveTag { id: string; name: string; address: string; dataType: string; unit: string; mesParameter: string | null; scale: number; offset: number; simulator: any; value: any; quality: string; timestamp: string | null; error: string | null; simulated: boolean }
interface LiveConn { id: string; name: string; description: string; protocol: string; host: string; port: number | null; params: any; scanRateMs: number; mode: 'SIMULATION' | 'LIVE'; enabled: boolean; equipmentId: string | null; status: string; simulated: boolean; latencyMs: number | null; lastError: string | null; lastOkAt: string | null; tags: LiveTag[] }
interface TestStep { step: string; ok: boolean; ms: number; message: string }
interface AuditRow { id: string; timestamp: string; action: string; target: string | null; user: string; status: string; details: any }

const STATUS_STYLE: Record<string, { chip: string; dot: string; label: string }> = {
  CONNECTED: { chip: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30', dot: 'bg-emerald-500 animate-pulse', label: 'CONNECTED' },
  SIMULATION: { chip: 'bg-amber-500/15 text-amber-700 dark:text-amber-400 border border-amber-500/30', dot: 'bg-amber-500 animate-pulse', label: 'SIMULATION (TEST DATA)' },
  DEGRADED: { chip: 'bg-amber-500/15 text-amber-700 dark:text-amber-400 border border-amber-500/30', dot: 'bg-amber-500', label: 'DEGRADED' },
  OFFLINE: { chip: 'bg-rose-500/15 text-rose-600 dark:text-rose-400 border border-rose-500/30', dot: 'bg-rose-500', label: 'OFFLINE' },
  CONNECTING: { chip: 'bg-blue-500/15 text-blue-600 dark:text-blue-400 border border-blue-500/30', dot: 'bg-blue-500 animate-pulse', label: 'CONNECTING' },
  DISABLED: { chip: 'bg-slate-500/10 text-slate-500 dark:text-slate-400 border border-slate-500/20', dot: 'bg-slate-400', label: 'DISABLED' },
};

const input = 'w-full bg-slate-50 dark:bg-[#0D1B2A] border border-slate-200 dark:border-[#1F3A5C] rounded-lg p-2 text-xs text-slate-800 dark:text-white focus:outline-none focus:border-blue-500';
const lbl = 'block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1';

function ago(ts: string | null) {
  if (!ts) return '-';
  const s = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
}
const fmtVal = (v: any) => (v === null || v === undefined ? '-' : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v));

export default function PlcConnect({ token }: { token: string | null }) {
  const headers = useMemo(() => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }), [token]);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [live, setLive] = useState<LiveConn[]>([]);
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [equipment, setEquipment] = useState<{ id: string; code: string; name: string }[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [pollMs, setPollMs] = useState(2000);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [testing, setTesting] = useState('');
  const [testResults, setTestResults] = useState<Record<string, { success: boolean; message: string; latencyMs: number; steps: TestStep[]; simulated: boolean }>>({});
  const [connModal, setConnModal] = useState<{ edit: LiveConn | null } | null>(null);
  const [tagModal, setTagModal] = useState<{ edit: LiveTag | null } | null>(null);

  const api = useCallback(async (path: string, init?: RequestInit) => {
    const res = await fetch(getApiUrl(path), { ...init, headers: { ...headers, ...(init?.headers || {}) } });
    if (!res.ok) {
      const e = await res.json().catch(() => null);
      throw new Error(Array.isArray(e?.message) ? e.message.join(', ') : e?.message || `Request failed (${res.status})`);
    }
    return res.json();
  }, [headers]);

  const loadLive = useCallback(async () => {
    try {
      const d = await api('/plc/live');
      setLive(d.connections);
      setError('');
    } catch (e: any) { setError(e.message); }
  }, [api]);
  const loadAudit = useCallback(async () => { try { setAudit(await api('/plc/audit?limit=50')); } catch { /* shown via live error */ } }, [api]);

  useEffect(() => {
    (async () => {
      try {
        setMeta(await api('/plc/protocols'));
        await Promise.all([loadLive(), loadAudit()]);
        try { setEquipment((await api('/reports/options')).equipment || []); } catch { /* optional */ }
      } catch (e: any) { setError(e.message); } finally { setLoading(false); }
    })();
  }, [api, loadLive, loadAudit]);

  useEffect(() => {
    if (!pollMs) return;
    const t = setInterval(loadLive, pollMs);
    return () => clearInterval(t);
  }, [pollMs, loadLive]);

  useEffect(() => { if (!selectedId && live.length) setSelectedId(live[0].id); if (selectedId && live.length && !live.some((c) => c.id === selectedId)) setSelectedId(live[0].id); }, [live, selectedId]);

  const selected = live.find((c) => c.id === selectedId) || null;
  const refreshAll = async () => { await Promise.all([loadLive(), loadAudit()]); };

  const act = async (fn: () => Promise<any>, ok: string) => {
    try { await fn(); toast.success(ok); await refreshAll(); } catch (e: any) { toast.error(e.message); }
  };
  const runTest = async (c: LiveConn) => {
    setTesting(c.id);
    try {
      const r = await api(`/plc/connections/${c.id}/test`, { method: 'POST' });
      setTestResults((p) => ({ ...p, [c.id]: r }));
    } catch (e: any) {
      setTestResults((p) => ({ ...p, [c.id]: { success: false, message: e.message, latencyMs: 0, steps: [], simulated: false } }));
    } finally { setTesting(''); loadAudit(); }
  };

  const tags = (selected?.tags || []).filter((t) => !search || `${t.name} ${t.address} ${t.mesParameter || ''}`.toLowerCase().includes(search.toLowerCase()));

  if (loading) return <div className="flex items-center gap-2 text-xs text-slate-500"><Loader2 size={14} className="animate-spin" /> Loading PLC Connect...</div>;

  return (
    <div className="space-y-6 font-sans">
      {/* Header */}
      <div className="border-b dark:border-slate-700/50 pb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-lg font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <Plug className="text-blue-500 animate-pulse" size={20} />
            <span>PLC Connect: Universal Industrial Connectivity</span>
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Connect PLCs and gateways to the MES through one protocol-independent manager: connections, tag mapping and live monitoring. Read-only. Testing mode needs no hardware.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={refreshAll} className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-bold transition flex items-center gap-1.5 shadow-sm"><RefreshCw size={13} /><span>Refresh</span></button>
          <button type="button" onClick={() => setConnModal({ edit: null })} className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-bold transition flex items-center gap-1.5 shadow-sm"><Plus size={13} /><span>Add connection</span></button>
        </div>
      </div>

      {meta && !meta.deployment.physicalConnectionsEnabled && (
        <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs text-amber-800 dark:text-amber-300 flex items-start gap-2">
          <FlaskConical size={15} className="shrink-0 mt-0.5" />
          <span>
            {meta.deployment.appMode === 'demo' ? 'This is a demo deployment: physical PLC connections are disabled.' : 'No PLC hosts are allowed in this deployment yet, so LIVE connections cannot be made from this server.'}{' '}
            <b>Testing mode (Simulation)</b> works fully. To allow real PLCs, a system administrator sets <code className="font-mono">PLC_ALLOWED_HOSTS</code> for this deployment (a cloud server also needs network access to the plant, for example a VPN).
          </span>
        </div>
      )}
      {error && <div className="p-3 rounded-lg bg-rose-500/10 border border-rose-500/30 text-xs text-rose-600 flex items-center gap-1.5"><AlertTriangle size={14} /> {error}</div>}

      {/* Connections */}
      {live.length === 0 ? (
        <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400 rounded-xl border-2 border-dashed border-[#174A7C]/25">
          No connections yet. Click <b>Add connection</b>, choose <b>Simulator (testing)</b> to try the page without any hardware, or <b>Modbus TCP</b> for a real PLC.
        </div>
      ) : (
        <div className="space-y-3">
          {live.map((c) => {
            const st = STATUS_STYLE[c.simulated && c.enabled && c.status !== 'DISABLED' ? 'SIMULATION' : c.status] || STATUS_STYLE.DISABLED;
            const tr = testResults[c.id];
            const proto = meta?.protocols.find((p) => p.protocol === c.protocol);
            return (
              <div key={c.id} onClick={() => setSelectedId(c.id)}
                className={`p-4 rounded-xl border-2 bg-slate-50/70 dark:bg-[#102237] space-y-3 shadow-inner cursor-pointer transition ${selectedId === c.id ? 'border-[#174A7C]' : 'border-[#174A7C]/25 dark:border-[#174A7C]/35'}`}>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="p-2 rounded-lg bg-blue-500/10 text-blue-600 dark:text-blue-400"><Server size={20} /></div>
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-black text-slate-900 dark:text-white">{c.name}</span>
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-200 dark:bg-[#1F3A5C] text-slate-700 dark:text-slate-200">{(proto?.label || c.protocol).toUpperCase()}</span>
                        <span className={`px-2 py-0.5 rounded-full text-xs font-extrabold flex items-center gap-1 ${st.chip}`}><span className={`w-1.5 h-1.5 rounded-full ${st.dot}`} />{st.label}</span>
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400 font-mono mt-0.5">
                        {proto?.needsNetwork ? `${c.host}:${c.port}` : 'No network (generated values)'} | Mode: {c.mode} | Scan: {c.scanRateMs} ms | Latency: {c.latencyMs ?? '-'} ms | Tags: {c.tags.length}
                      </div>
                      {c.lastError && c.status !== 'CONNECTED' && c.status !== 'DISABLED' && <div className="text-xs text-rose-500 mt-0.5">{c.lastError}</div>}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2" onClick={(e) => e.stopPropagation()}>
                    <div className="flex items-center gap-1 bg-white dark:bg-[#142A45] border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1 text-xs">
                      <span className="text-xs font-bold text-slate-400 uppercase">Polling:</span>
                      <select value={pollMs} onChange={(e) => setPollMs(Number(e.target.value))} className="bg-transparent text-slate-800 dark:text-white font-bold text-xs focus:outline-none cursor-pointer">
                        <option value={1000}>1 s</option><option value={2000}>2 s</option><option value={5000}>5 s</option><option value={0}>Paused</option>
                      </select>
                    </div>
                    <button type="button" disabled={testing === c.id} onClick={() => runTest(c)} className="px-3 py-1.5 bg-white dark:bg-[#142A45] border border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-[#1A365D] text-slate-800 dark:text-white rounded-lg text-xs font-bold flex items-center gap-1.5 disabled:opacity-50">
                      {testing === c.id ? <Loader2 size={13} className="animate-spin" /> : <Activity size={13} />} Test
                    </button>
                    <button type="button" onClick={() => act(() => api(`/plc/connections/${c.id}/${c.enabled ? 'disable' : 'enable'}`, { method: 'POST' }), c.enabled ? 'Connection disabled' : 'Connection enabled')}
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 ${c.enabled ? 'bg-slate-700 hover:bg-slate-600 text-white' : 'bg-emerald-600 hover:bg-emerald-500 text-white'}`}>
                      {c.enabled ? <><Pause size={13} /> Disable</> : <><Play size={13} /> Enable</>}
                    </button>
                    <button type="button" title="Edit connection" onClick={() => setConnModal({ edit: c })} className="p-1.5 rounded-lg border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#1A365D]"><Pencil size={14} /></button>
                    <button type="button" title="Delete connection" onClick={() => { if (window.confirm(`Delete connection "${c.name}" and all its tags?`)) act(() => api(`/plc/connections/${c.id}`, { method: 'DELETE' }), 'Connection deleted'); }} className="p-1.5 rounded-lg border border-rose-300 dark:border-rose-800 text-rose-500 hover:bg-rose-500/10"><Trash2 size={14} /></button>
                  </div>
                </div>

                {tr && (
                  <div className={`p-2.5 rounded-lg text-xs border ${tr.success ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20' : 'bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/20'}`} onClick={(e) => e.stopPropagation()}>
                    <div className="flex items-center justify-between gap-2 font-bold">
                      <span>{tr.success ? 'Test passed' : 'Test failed'}: {tr.message}{tr.simulated ? ' (simulation)' : ''}</span>
                      <span className="font-mono">{tr.latencyMs} ms</span>
                    </div>
                    <div className="mt-1.5 space-y-0.5">
                      {tr.steps.map((s, i) => (
                        <div key={i} className="flex items-center gap-1.5 font-mono">
                          {s.ok ? <CheckCircle2 size={12} /> : <XCircle size={12} />}<span className="font-bold">{s.step}</span><span>- {s.message}</span><span className="opacity-60">({s.ms} ms)</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Live monitor */}
      {selected && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-bold text-slate-900 dark:text-white">Live monitor: {selected.name}</h4>
              {selected.simulated && <p className="text-[11px] text-amber-700 dark:text-amber-400">Simulated values: test data only, never used for production records, OEE or batch evidence.</p>}
            </div>
            <div className="flex items-center gap-2">
              <div className="relative"><Search size={13} className="absolute left-2.5 top-2.5 text-slate-400" /><input className={`${input} pl-8 w-52`} placeholder="Search tags..." value={search} onChange={(e) => setSearch(e.target.value)} /></div>
              <button type="button" onClick={() => setTagModal({ edit: null })} className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-bold flex items-center gap-1.5 shadow-sm"><Plus size={13} /> Add tag</button>
            </div>
          </div>
          <div className="border-2 border-[#174A7C]/25 dark:border-[#174A7C]/35 rounded-xl overflow-hidden bg-white dark:bg-[#142A45]">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="bg-slate-100 dark:bg-slate-950 text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400">
                    <th className="p-2.5">Tag</th><th className="p-2.5">Address</th><th className="p-2.5">Type</th><th className="p-2.5 text-right">Value</th><th className="p-2.5">Quality</th><th className="p-2.5">Updated</th><th className="p-2.5">MES parameter</th><th className="p-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#1F3A5C]/60 text-slate-800 dark:text-slate-200">
                  {tags.length === 0 && <tr><td colSpan={8} className="p-6 text-center text-slate-500">{selected.tags.length ? 'No tags match your search.' : 'No tags yet. Click Add tag.'}</td></tr>}
                  {tags.map((t) => (
                    <tr key={t.id} className="hover:bg-slate-50 dark:hover:bg-[#102237]/60">
                      <td className="p-2.5 font-mono font-bold">{t.name}</td>
                      <td className="p-2.5 font-mono text-slate-500">{t.address || '(simulated)'}</td>
                      <td className="p-2.5 font-mono">{t.dataType}</td>
                      <td className={`p-2.5 text-right font-mono font-bold ${t.simulated ? 'text-amber-600 dark:text-amber-400' : ''}`} title={t.error || ''}>{fmtVal(t.value)} <span className="text-slate-400 font-normal">{t.unit}</span></td>
                      <td className="p-2.5">
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${t.quality === 'GOOD' ? 'bg-emerald-500/15 text-emerald-600' : t.quality === 'NO_DATA' ? 'bg-slate-500/10 text-slate-500' : 'bg-rose-500/15 text-rose-600'}`}>{t.quality === 'NO_DATA' ? 'NO DATA' : t.quality}</span>
                        {t.simulated && t.quality === 'GOOD' && <span className="ml-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-400">SIM</span>}
                        {t.error && <div className="text-[10px] text-rose-500 mt-0.5 max-w-[16rem]">{t.error}</div>}
                      </td>
                      <td className="p-2.5 text-slate-500">{ago(t.timestamp)}</td>
                      <td className="p-2.5">{t.mesParameter ? t.mesParameter.replace('_', ' ') : '-'}</td>
                      <td className="p-2.5 text-right whitespace-nowrap">
                        <button type="button" title="Edit tag" onClick={() => setTagModal({ edit: t })} className="p-1 text-blue-500 hover:text-blue-700"><Pencil size={14} /></button>
                        <button type="button" title="Delete tag" onClick={() => { if (window.confirm(`Delete tag "${t.name}"?`)) act(() => api(`/plc/connections/${selected.id}/tags/${t.id}`, { method: 'DELETE' }), 'Tag deleted'); }} className="p-1 text-rose-500 hover:text-rose-700"><Trash2 size={14} /></button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Audit */}
      <div className="space-y-2">
        <h4 className="text-sm font-bold text-slate-900 dark:text-white">Audit log <span className="font-normal text-slate-400">(latest 50)</span></h4>
        <div className="border-2 border-[#174A7C]/25 dark:border-[#174A7C]/35 rounded-xl overflow-hidden bg-white dark:bg-[#142A45]">
          <div className="overflow-x-auto max-h-72 overflow-y-auto">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0"><tr className="bg-slate-100 dark:bg-slate-950 text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400"><th className="p-2.5">Time</th><th className="p-2.5">Action</th><th className="p-2.5">Target</th><th className="p-2.5">User</th><th className="p-2.5">Result</th></tr></thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1F3A5C]/60 text-slate-800 dark:text-slate-200">
                {audit.length === 0 && <tr><td colSpan={5} className="p-4 text-center text-slate-500">No activity yet.</td></tr>}
                {audit.map((a) => (
                  <tr key={a.id}>
                    <td className="p-2.5 font-mono text-slate-500 whitespace-nowrap">{new Date(a.timestamp).toLocaleString()}</td>
                    <td className="p-2.5 font-bold">{a.action.replace(/_/g, ' ')}</td>
                    <td className="p-2.5">{a.target || '-'}</td>
                    <td className="p-2.5">{a.user}</td>
                    <td className="p-2.5"><span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${a.status === 'SUCCESS' ? 'bg-emerald-500/15 text-emerald-600' : 'bg-rose-500/15 text-rose-600'}`}>{a.status}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {connModal && meta && <ConnectionModal meta={meta} edit={connModal.edit} equipment={equipment} onClose={() => setConnModal(null)}
        onSave={async (body) => { await api(connModal.edit ? `/plc/connections/${connModal.edit.id}` : '/plc/connections', { method: connModal.edit ? 'PUT' : 'POST', body: JSON.stringify(body) }); toast.success(connModal.edit ? 'Connection updated' : 'Connection added'); setConnModal(null); await refreshAll(); }} />}
      {tagModal && meta && selected && <TagModal meta={meta} conn={selected} edit={tagModal.edit} onClose={() => setTagModal(null)}
        onSave={async (body) => { await api(tagModal.edit ? `/plc/connections/${selected.id}/tags/${tagModal.edit.id}` : `/plc/connections/${selected.id}/tags`, { method: tagModal.edit ? 'PUT' : 'POST', body: JSON.stringify(body) }); toast.success(tagModal.edit ? 'Tag updated' : 'Tag added'); setTagModal(null); await refreshAll(); }} />}
    </div>
  );
}

function ModalShell({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  // Portal to <body> so an animated/transformed ancestor cannot scope the overlay to <main>
  return createPortal(
    <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-[100] flex items-start sm:items-center justify-center p-4 overflow-y-auto">
      <div className="bg-white dark:bg-[#142A45] border-2 border-[#174A7C]/25 dark:border-[#174A7C]/35 rounded-2xl p-5 max-w-lg w-full shadow-2xl space-y-4 my-auto">
        <div className="flex items-center justify-between border-b dark:border-slate-700/80 pb-3">
          <h3 className="text-base font-bold text-slate-900 dark:text-white">{title}</h3>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-600 dark:hover:text-white"><X size={18} /></button>
        </div>
        {children}
      </div>
    </div>,
    document.body
  );
}

function ConnectionModal({ meta, edit, equipment, onClose, onSave }: { meta: Meta; edit: LiveConn | null; equipment: { id: string; code: string; name: string }[]; onClose: () => void; onSave: (b: any) => Promise<void> }) {
  const [protocol, setProtocol] = useState(edit?.protocol || 'SIMULATOR');
  const def = meta.protocols.find((p) => p.protocol === protocol)!;
  const [name, setName] = useState(edit?.name || '');
  const [description, setDescription] = useState(edit?.description || '');
  const [mode, setMode] = useState<'SIMULATION' | 'LIVE'>(edit?.mode || 'SIMULATION');
  const [host, setHost] = useState(edit?.host || '');
  const [port, setPort] = useState<string>(String(edit?.port ?? def?.defaultPort ?? ''));
  const [scan, setScan] = useState(String(edit?.scanRateMs ?? 1000));
  const [equipmentId, setEquipmentId] = useState(edit?.equipmentId || '');
  const initParams = () => Object.fromEntries((def?.fields || []).map((f) => [f.key, edit?.params?.[f.key] ?? f.default ?? '']));
  const [params, setParams] = useState<Record<string, any>>(initParams);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const changeProtocol = (p: string) => {
    setProtocol(p);
    const d = meta.protocols.find((x) => x.protocol === p)!;
    setPort(String(d.defaultPort ?? ''));
    setParams(Object.fromEntries(d.fields.map((f) => [f.key, f.default ?? ''])));
    if (p === 'SIMULATOR') setMode('SIMULATION');
  };
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr('');
    try {
      await onSave({
        name, description, protocol, mode: protocol === 'SIMULATOR' ? 'SIMULATION' : mode, scanRateMs: Number(scan), equipmentId: equipmentId || null,
        ...(def.needsNetwork ? { host, port: Number(port) } : {}),
        params: Object.fromEntries(def.fields.map((f) => [f.key, f.type === 'number' ? Number(params[f.key]) : params[f.key]])),
      });
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };

  return (
    <ModalShell title={edit ? `Edit connection: ${edit.name}` : 'Add connection'} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        <div>
          <label className={lbl}>Protocol</label>
          <select className={input} disabled={!!edit} value={protocol} onChange={(e) => changeProtocol(e.target.value)}>
            {meta.protocols.map((p) => <option key={p.protocol} value={p.protocol}>{p.label}</option>)}
          </select>
          <p className="text-[11px] text-slate-500 mt-1">{def.description}</p>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="col-span-2"><label className={lbl}>Connection name</label><input className={input} required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Extraction line PLC" /></div>
          {def.needsNetwork && (<>
            <div><label className={lbl}>Host / IP address</label><input className={input} required value={host} onChange={(e) => setHost(e.target.value)} placeholder="192.168.1.20" /></div>
            <div><label className={lbl}>Port</label><input className={input} required type="number" min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)} /></div>
          </>)}
          {def.fields.map((f) => (
            <div key={f.key}>
              <label className={lbl}>{f.label}</label>
              {f.type === 'select'
                ? <select className={input} value={params[f.key]} onChange={(e) => setParams({ ...params, [f.key]: e.target.value })}>{f.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
                : <input className={input} type={f.type} min={f.min} max={f.max} required={f.required} value={params[f.key]} onChange={(e) => setParams({ ...params, [f.key]: e.target.value })} />}
              {f.help && <p className="text-[10px] text-slate-400 mt-0.5">{f.help}</p>}
            </div>
          ))}
          <div><label className={lbl}>Scan rate (ms)</label><input className={input} required type="number" min={meta.limits.minScanMs} max={meta.limits.maxScanMs} value={scan} onChange={(e) => setScan(e.target.value)} /></div>
          <div>
            <label className={lbl}>Mode</label>
            <select className={input} disabled={protocol === 'SIMULATOR'} value={protocol === 'SIMULATOR' ? 'SIMULATION' : mode} onChange={(e) => setMode(e.target.value as any)}>
              <option value="SIMULATION">SIMULATION (test data)</option><option value="LIVE">LIVE (real PLC)</option>
            </select>
          </div>
          <div className="col-span-2">
            <label className={lbl}>Equipment (optional)</label>
            <select className={input} value={equipmentId} onChange={(e) => setEquipmentId(e.target.value)}>
              <option value="">Not linked</option>
              {equipment.map((q) => <option key={q.id} value={q.id}>{q.code}{q.name && q.name !== q.code ? ` - ${q.name}` : ''}</option>)}
            </select>
          </div>
          <div className="col-span-2"><label className={lbl}>Description (optional)</label><input className={input} maxLength={500} value={description} onChange={(e) => setDescription(e.target.value)} /></div>
        </div>
        {protocol !== 'SIMULATOR' && mode === 'SIMULATION' && <p className="text-[11px] text-amber-700 dark:text-amber-400">Simulation mode uses generated values instead of contacting the PLC, so this setup can be demonstrated anywhere.</p>}
        {protocol !== 'SIMULATOR' && mode === 'LIVE' && !meta.deployment.physicalConnectionsEnabled && <p className="text-[11px] text-rose-500">LIVE connections are not permitted by this deployment yet (see the notice at the top of the page).</p>}
        {err && <div className="p-2 rounded bg-rose-500/10 border border-rose-500/20 text-rose-600 text-xs flex items-center gap-1.5"><AlertTriangle size={13} /> {err}</div>}
        <div className="flex justify-end gap-2 pt-2 border-t dark:border-slate-700/80">
          <button type="button" onClick={onClose} className="px-4 py-2 border dark:border-slate-700 rounded-lg text-xs font-bold text-slate-600 dark:text-slate-300">Cancel</button>
          <button type="submit" disabled={busy} className="px-4 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white rounded-lg text-xs font-bold flex items-center gap-1.5"><Save size={13} /> {busy ? 'Saving...' : 'Save connection'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

function TagModal({ meta, conn, edit, onClose, onSave }: { meta: Meta; conn: LiveConn; edit: LiveTag | null; onClose: () => void; onSave: (b: any) => Promise<void> }) {
  const def = meta.protocols.find((p) => p.protocol === conn.protocol)!;
  const [name, setName] = useState(edit?.name || '');
  const [address, setAddress] = useState(edit?.address || '');
  const [dataType, setDataType] = useState(edit?.dataType || 'FLOAT32');
  const [scale, setScale] = useState(String(edit?.scale ?? 1));
  const [offset, setOffset] = useState(String(edit?.offset ?? 0));
  const [unit, setUnit] = useState(edit?.unit || '');
  const [mes, setMes] = useState(edit?.mesParameter || '');
  const sim0 = edit?.simulator || {};
  const [waveform, setWaveform] = useState<string>(sim0.waveform || (dataType === 'BOOL' ? 'TOGGLE' : 'SINE'));
  const [min, setMin] = useState(String(sim0.min ?? 0));
  const [max, setMax] = useState(String(sim0.max ?? 100));
  const [period, setPeriod] = useState(String(sim0.periodSec ?? 60));
  const [initial, setInitial] = useState(String(sim0.initial ?? ''));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const needsSim = conn.simulated;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr('');
    try {
      await onSave({
        name, address, dataType, scale: Number(scale), offset: Number(offset), unit, mesParameter: mes || null,
        ...(needsSim ? { simulator: { waveform, min: Number(min), max: Number(max), periodSec: Number(period), initial: initial === '' ? undefined : Number(initial) } } : {}),
      });
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };

  return (
    <ModalShell title={edit ? `Edit tag: ${edit.name}` : `Add tag to ${conn.name}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <div className="col-span-2"><label className={lbl}>Tag name</label><input className={input} required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Reactor_Temp_PV" /></div>
          {conn.protocol !== 'SIMULATOR' && (
            <div className="col-span-2"><label className={lbl}>Address</label><input className={`${input} font-mono`} required value={address} onChange={(e) => setAddress(e.target.value)} placeholder="HR:100 or 40101" /><p className="text-[10px] text-slate-400 mt-0.5">{def.addressHelp}</p></div>
          )}
          <div><label className={lbl}>Data type</label><select className={input} value={dataType} onChange={(e) => setDataType(e.target.value)}>{meta.dataTypes.map((d) => <option key={d} value={d}>{d}</option>)}</select></div>
          <div><label className={lbl}>Unit</label><input className={input} maxLength={20} value={unit} onChange={(e) => setUnit(e.target.value)} placeholder="°C, bar, rpm..." /></div>
          {dataType !== 'BOOL' && (<>
            <div><label className={lbl}>Scale (multiply)</label><input className={input} type="number" step="any" value={scale} onChange={(e) => setScale(e.target.value)} /></div>
            <div><label className={lbl}>Offset (add)</label><input className={input} type="number" step="any" value={offset} onChange={(e) => setOffset(e.target.value)} /></div>
          </>)}
          <div className="col-span-2"><label className={lbl}>MES parameter (optional)</label>
            <select className={input} value={mes} onChange={(e) => setMes(e.target.value)}><option value="">Not mapped</option>{meta.mesParameters.map((m) => <option key={m} value={m}>{m.replace('_', ' ')}</option>)}</select>
            <p className="text-[10px] text-slate-400 mt-0.5">Saved now; used by production event rules in a later release.</p></div>
        </div>
        {needsSim && (
          <div className="p-3 rounded-lg bg-amber-500/5 border border-amber-500/30 space-y-2">
            <div className="text-[11px] font-bold text-amber-700 dark:text-amber-400 uppercase tracking-wider">Simulation settings (test data)</div>
            <div className="grid grid-cols-2 gap-3">
              <div className="col-span-2"><label className={lbl}>Waveform</label><select className={input} value={waveform} onChange={(e) => setWaveform(e.target.value)}>{meta.waveforms.map((w) => <option key={w} value={w}>{w.replace('_', ' ')}</option>)}</select></div>
              <div><label className={lbl}>Minimum</label><input className={input} type="number" step="any" value={min} onChange={(e) => setMin(e.target.value)} /></div>
              <div><label className={lbl}>Maximum</label><input className={input} type="number" step="any" value={max} onChange={(e) => setMax(e.target.value)} /></div>
              <div><label className={lbl}>Period (seconds)</label><input className={input} type="number" min={1} value={period} onChange={(e) => setPeriod(e.target.value)} /></div>
              {waveform === 'CONSTANT' && <div><label className={lbl}>Constant value</label><input className={input} type="number" step="any" value={initial} onChange={(e) => setInitial(e.target.value)} /></div>}
            </div>
          </div>
        )}
        {err && <div className="p-2 rounded bg-rose-500/10 border border-rose-500/20 text-rose-600 text-xs flex items-center gap-1.5"><AlertTriangle size={13} /> {err}</div>}
        <div className="flex justify-end gap-2 pt-2 border-t dark:border-slate-700/80">
          <button type="button" onClick={onClose} className="px-4 py-2 border dark:border-slate-700 rounded-lg text-xs font-bold text-slate-600 dark:text-slate-300">Cancel</button>
          <button type="submit" disabled={busy} className="px-4 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white rounded-lg text-xs font-bold flex items-center gap-1.5"><Save size={13} /> {busy ? 'Saving...' : 'Save tag'}</button>
        </div>
      </form>
    </ModalShell>
  );
}
