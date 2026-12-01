/**
 * ============================================================================
 * SHOPFLOOR OPERATOR EXECUTION STATION
 * ============================================================================
 * @module Operator
 * @description Operator terminal for the active plant. Every value on this page comes from the
 * database or from PLC Connect:
 *   - work orders, quantities and status      -> GET /work-orders
 *   - steps, instructions, BOM, machines      -> GET /work-orders/:id/execution (recipe, else routing)
 *   - live machine readings                   -> GET /plc/machines/:machineId/live (PLC Connect tags)
 *   - electronic signature                    -> POST /compliance/sign (must succeed, no fallback)
 *   - good / scrap counts                     -> PATCH /work-orders/:id/increment (entered by the operator)
 * Nothing is invented: a value that is not available is shown as "not available".
 * Note: step completion is still remembered in this browser only (not yet stored in the database).
 *
 * @compliance FDA 21 CFR Part 11 Electronic Signatures, IATF 16949 Error Proofing, GAMP 5
 */

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useShopfloorStore } from '../context/shopfloorStore';
import {
  Play, Pause, Square, CheckCircle2, Clock, Layers, Thermometer, PenTool, ShieldCheck,
  Activity, Check, X, FileCheck, RefreshCw, Lock, Box, QrCode, AlertTriangle,
} from 'lucide-react';
import { getApiUrl } from '../config';
import { toast } from '../context/toastStore';
import QrScannerModal from '../components/QrScannerModal';
import DiscreteAssemblyStation from '../components/DiscreteAssemblyStation';

interface BomComponent { componentCode: string; componentName: string; componentType: string; quantity: number | null; uom: string }
interface ExecStep {
  stepNumber: number; operationNo: number; operationCode: string; operationName: string;
  machineCode: string; machineId: string | null; machineName: string; workCenter: string;
  instruction: string; verification: string; signoffRole: string; cpp: string; components: BomComponent[];
}
interface ExecPayload {
  workOrder: { id: string; woNumber: string; status: string; productSku: string; productName: string; uom: string; targetQuantity: number; completedQuantity: number; scrapQuantity: number };
  recipe: { code: string; name: string; version: string; plannedYieldPct: number } | null;
  source: 'RECIPE' | 'ROUTING' | 'NONE';
  steps: ExecStep[];
  bom: BomComponent[];
  machines: Array<{ id: string; code: string; name: string }>;
}
interface LiveTag { id: string; name: string; mesParameter: string | null; unit: string; value: any; quality: string; timestamp: string | null; simulated: boolean; connection: string; connectionStatus: string }

const STATUS_ORDER: Record<string, number> = { IN_PROGRESS: 0, PAUSED: 1, RELEASED: 2, PLANNED: 3, COMPLETED: 4, REVIEWED: 5, CLOSED: 6, DRAFT: 7 };
const progressKey = (woId: string) => 'ugam_op_progress_v2_' + woId;

function formatValue(v: any): string {
  if (v === null || v === undefined) return '-';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(2);
  return String(v);
}

export default function Operator() {
  const { token, user } = useShopfloorStore();
  const authHeaders = useMemo(() => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }), [token]);

  const [workOrders, setWorkOrders] = useState<any[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState('');
  const [selectedWoId, setSelectedWoId] = useState('');
  const [exec, setExec] = useState<ExecPayload | null>(null);
  const [loadingExec, setLoadingExec] = useState(false);
  const [execError, setExecError] = useState('');
  const [completed, setCompleted] = useState<number[]>([]);
  const [activeStepIndex, setActiveStepIndex] = useState(0);
  const [selectedMachineId, setSelectedMachineId] = useState('');

  const [stepState, setStepState] = useState<'RUNNING' | 'PAUSED' | 'STOPPED'>('RUNNING');
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  const [liveTags, setLiveTags] = useState<LiveTag[]>([]);
  const [liveError, setLiveError] = useState('');

  const [showSignModal, setShowSignModal] = useState(false);
  const [signUsername, setSignUsername] = useState(user?.username || '');
  const [signPassword, setSignPassword] = useState('');
  const [signReason, setSignReason] = useState('I verify step execution and adherence to the recipe');
  const [signError, setSignError] = useState('');
  const [isSigning, setIsSigning] = useState(false);
  const [signedSuccess, setSignedSuccess] = useState(false);

  const [showQrScanner, setShowQrScanner] = useState(false);
  const [verifiedComponents, setVerifiedComponents] = useState<Record<string, boolean>>({});
  const [activeScanningComponent, setActiveScanningComponent] = useState<string | null>(null);

  const [goodInput, setGoodInput] = useState('');
  const [scrapInput, setScrapInput] = useState('');
  const [recording, setRecording] = useState(false);

  // ------------------------------------------------------------------ work order list
  const loadList = useCallback(async () => {
    setLoadingList(true);
    setListError('');
    try {
      const res = await fetch(getApiUrl('/work-orders'), { headers: authHeaders });
      if (!res.ok) throw new Error(`Could not load work orders (${res.status})`);
      const data = await res.json();
      const list = (Array.isArray(data) ? data : []).sort((a: any, b: any) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9));
      setWorkOrders(list);
      setSelectedWoId((prev) => (prev && list.some((w: any) => w.id === prev) ? prev : list[0]?.id || ''));
    } catch (e: any) {
      setListError(e.message || 'Could not load work orders');
      setWorkOrders([]);
    } finally {
      setLoadingList(false);
    }
  }, [authHeaders]);

  useEffect(() => { if (token) loadList(); }, [token, loadList]);

  // ------------------------------------------------------------------ execution data for the selected work order
  const loadExec = useCallback(async (woId: string, keepStep = false) => {
    if (!woId) { setExec(null); return; }
    setLoadingExec(true);
    setExecError('');
    try {
      const res = await fetch(getApiUrl(`/work-orders/${woId}/execution`), { headers: authHeaders });
      if (!res.ok) throw new Error(`Could not load the work order (${res.status})`);
      const data: ExecPayload = await res.json();
      setExec(data);
      let done: number[] = [];
      try {
        const saved = JSON.parse(localStorage.getItem(progressKey(woId)) || 'null');
        if (saved && Array.isArray(saved.completed)) done = saved.completed.filter((n: any) => data.steps.some((s) => s.stepNumber === n));
      } catch { /* ignore corrupt local state */ }
      setCompleted(done);
      if (!keepStep) {
        const firstOpen = data.steps.findIndex((s) => !done.includes(s.stepNumber));
        setActiveStepIndex(firstOpen === -1 ? Math.max(data.steps.length - 1, 0) : firstOpen);
        setVerifiedComponents({});
      }
    } catch (e: any) {
      setExecError(e.message || 'Could not load the work order');
      setExec(null);
    } finally {
      setLoadingExec(false);
    }
  }, [authHeaders]);

  useEffect(() => { loadExec(selectedWoId); }, [selectedWoId, loadExec]);

  const steps = exec?.steps || [];
  const activeStep: ExecStep | undefined = steps[activeStepIndex];
  const stepStatus = (s: ExecStep): 'COMPLETED' | 'RUNNING' | 'QUEUED' => {
    if (completed.includes(s.stepNumber)) return 'COMPLETED';
    const firstOpen = steps.find((x) => !completed.includes(x.stepNumber));
    return firstOpen && firstOpen.stepNumber === s.stepNumber ? 'RUNNING' : 'QUEUED';
  };

  // keep the machine selector in sync with the active step
  useEffect(() => { if (activeStep?.machineId) setSelectedMachineId(activeStep.machineId); }, [activeStep?.machineId, activeStepIndex]);

  // elapsed timer restarts for every step
  useEffect(() => { setElapsedSeconds(0); setStepState('RUNNING'); }, [activeStepIndex, selectedWoId]);
  useEffect(() => {
    if (stepState !== 'RUNNING') return;
    const t = setInterval(() => setElapsedSeconds((p) => p + 1), 1000);
    return () => clearInterval(t);
  }, [stepState]);

  // ------------------------------------------------------------------ live PLC readings for the machine
  const liveMachineId = selectedMachineId || activeStep?.machineId || '';
  useEffect(() => {
    setLiveTags([]);
    setLiveError('');
    if (!liveMachineId || !token) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch(getApiUrl(`/plc/machines/${liveMachineId}/live`), { headers: authHeaders });
        if (!res.ok) throw new Error(`Live data unavailable (${res.status})`);
        const data = await res.json();
        if (!cancelled) { setLiveTags(data.tags || []); setLiveError(''); }
      } catch (e: any) {
        if (!cancelled) setLiveError(e.message || 'Live data unavailable');
      }
    };
    poll();
    const t = setInterval(poll, 2000);
    return () => { cancelled = true; clearInterval(t); };
  }, [liveMachineId, token, authHeaders]);

  // ------------------------------------------------------------------ handlers
  const formatElapsed = (sec: number) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;

  const handleMachineChange = (id: string) => {
    setSelectedMachineId(id);
    const idx = steps.findIndex((s) => s.machineId === id && !completed.includes(s.stepNumber));
    const any = idx !== -1 ? idx : steps.findIndex((s) => s.machineId === id);
    if (any !== -1) setActiveStepIndex(any);
  };

  const handleComponentQrScan = (scannedCode: string) => {
    const expected = (activeScanningComponent || '').toUpperCase();
    let candidate = scannedCode.trim();
    try { const p = JSON.parse(scannedCode); candidate = String(p?.sku || p?.code || p?.material || candidate); } catch { /* plain text */ }
    if (expected && !candidate.toUpperCase().includes(expected)) {
      toast.error(`Scanned code "${candidate}" does not match the required component ${activeScanningComponent}.`);
      return false;
    }
    setVerifiedComponents((prev) => ({ ...prev, [expected || candidate.toUpperCase()]: true }));
    return true;
  };

  const isVerified = (code: string) => Boolean(verifiedComponents[code.toUpperCase()]);
  const unverifiedComponent = activeStep?.components.find((c) => !isVerified(c.componentCode));

  const triggerSignAndComplete = () => {
    if (!activeStep) return;
    if (unverifiedComponent) {
      toast.warning(`Poka-Yoke: scan the container for ${unverifiedComponent.componentCode} (${unverifiedComponent.componentName}) before sign-off.`);
      setActiveScanningComponent(unverifiedComponent.componentCode);
      setShowQrScanner(true);
      return;
    }
    setSignError('');
    setSignPassword('');
    setShowSignModal(true);
  };

  const handleSignSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeStep || !exec) return;
    setIsSigning(true);
    setSignError('');
    try {
      const res = await fetch(getApiUrl('/compliance/sign'), {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          username: signUsername,
          password: signPassword,
          meaning: `${signReason} - ${exec.workOrder.woNumber} step ${activeStep.stepNumber} (${activeStep.operationName})${activeStep.machineCode ? ' on ' + activeStep.machineCode : ''}`,
        }),
      });
      if (!res.ok) {
        let msg = 'Electronic signature rejected. The step was NOT completed.';
        try { const b = await res.json(); if (b?.message) msg = String(b.message); } catch { /* keep default */ }
        setSignError(msg);
        return;
      }
      const next = Array.from(new Set([...completed, activeStep.stepNumber]));
      setCompleted(next);
      try { localStorage.setItem(progressKey(exec.workOrder.id), JSON.stringify({ completed: next, timestamp: Date.now() })); } catch { /* ignore */ }
      setShowSignModal(false);
      setSignedSuccess(true);
      setTimeout(() => setSignedSuccess(false), 4000);
      toast.success(`Step ${activeStep.stepNumber} (${activeStep.operationName}) signed.`);
      if (activeStepIndex < steps.length - 1) setActiveStepIndex(activeStepIndex + 1);
    } catch (err: any) {
      setSignError(err?.message || 'Could not reach the server. The step was NOT completed.');
    } finally {
      setIsSigning(false);
    }
  };

  const handleRecordOutput = async () => {
    if (!exec) return;
    const good = Number(goodInput || 0);
    const scrap = Number(scrapInput || 0);
    if (!Number.isFinite(good) || !Number.isFinite(scrap) || good < 0 || scrap < 0 || (good === 0 && scrap === 0)) {
      toast.warning('Enter a good and/or scrap quantity greater than zero.');
      return;
    }
    setRecording(true);
    try {
      const res = await fetch(getApiUrl(`/work-orders/${exec.workOrder.id}/increment`), {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ good, scrap, machineId: liveMachineId || undefined }),
      });
      if (!res.ok) {
        let msg = `Could not record output (${res.status})`;
        try { const b = await res.json(); if (b?.message) msg = String(b.message); } catch { /* keep default */ }
        toast.error(msg);
        return;
      }
      toast.success('Output recorded.');
      setGoodInput('');
      setScrapInput('');
      await loadExec(exec.workOrder.id, true);
      loadList();
    } finally {
      setRecording(false);
    }
  };

  // ------------------------------------------------------------------ derived values
  const wo = exec?.workOrder || workOrders.find((w) => w.id === selectedWoId);
  const uom = exec?.workOrder?.uom || 'PCS';
  const targetQty = Number(wo?.targetQuantity ?? 0);
  const currentGood = Number(wo?.completedQuantity ?? 0);
  const currentScrap = Number(wo?.scrapQuantity ?? 0);
  const totalProduced = currentGood + currentScrap;
  const batchYield = totalProduced > 0 ? ((currentGood / totalProduced) * 100).toFixed(1) : null;
  const progressPct = targetQty > 0 ? Math.min(Math.round((currentGood / targetQty) * 100), 100) : 0;
  const remainingQty = Math.max(targetQty - currentGood, 0);
  const recipeLabel = exec?.recipe ? `${exec.recipe.code} Rev ${exec.recipe.version}` : exec?.source === 'ROUTING' ? 'Routing (no recipe linked)' : 'No recipe';
  const selectedMachine = exec?.machines.find((m) => m.id === liveMachineId);

  const isDiscreteAssembly = Boolean(
    wo && (
      (wo as any).type === 'DISCRETE' || (wo as any).productType === 'DISCRETE' ||
      wo.productSku?.startsWith('SEAT-') || (wo as any).metadata?.isSerializedAssembly
    ),
  );
  if (isDiscreteAssembly) {
    return (
      <DiscreteAssemblyStation
        workOrder={workOrders.find((w) => w.id === selectedWoId) || wo}
        workOrders={workOrders}
        onSelectWorkOrder={(id: string) => setSelectedWoId(id)}
        currentUser={user}
      />
    );
  }

  const card = 'bg-white dark:bg-[#142A45] border-2 border-[#174A7C]/25 dark:border-[#174A7C]/35 rounded-xl shadow-sm';
  const selectCls = 'bg-slate-50 dark:bg-[#102237] border border-slate-200 dark:border-[#1F3A5C] text-slate-900 dark:text-white text-xs font-bold rounded-lg px-2.5 py-1.5 focus:outline-none focus:border-blue-500 cursor-pointer shadow-sm';

  // ------------------------------------------------------------------ empty / error states
  if (loadingList && workOrders.length === 0) {
    return <div className="p-8 text-sm text-slate-500 flex items-center gap-2"><RefreshCw size={14} className="animate-spin" /> Loading work orders...</div>;
  }
  if (listError) {
    return (
      <div className={`${card} p-6 text-sm flex items-center gap-3 text-rose-600`}>
        <AlertTriangle size={18} /> {listError}
        <button onClick={loadList} className="ml-auto px-3 py-1.5 rounded bg-blue-600 text-white text-xs font-bold">Retry</button>
      </div>
    );
  }
  if (workOrders.length === 0) {
    return (
      <div className={`${card} p-8 text-center space-y-1`}>
        <Layers size={28} className="mx-auto text-slate-400" />
        <h2 className="text-base font-bold text-slate-900 dark:text-white">No work orders for this plant</h2>
        <p className="text-xs text-slate-500 dark:text-slate-400">A Production Manager has to create and release a work order before it can be executed here.</p>
      </div>
    );
  }

  return (
    <div className="space-y-2.5 font-sans">
      {/* 1. HEADER & SELECTION STRIP */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
        <div className="flex flex-col justify-start items-start text-left">
          <div className="flex flex-wrap items-center gap-2 mb-1">
            <span className="px-2 py-0.5 rounded text-[10px] font-bold border bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/25">SHOPFLOOR OPERATOR STATION</span>
            <span className="px-2 py-0.5 rounded text-[10px] font-bold border bg-slate-100 dark:bg-[#102237] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-[#1F3A5C]">{recipeLabel}</span>
            {wo && <span className="px-2 py-0.5 rounded text-[10px] font-bold border bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/25">{String(wo.status).replace('_', ' ')}</span>}
          </div>
          <h1 className="text-lg font-bold tracking-tight text-slate-900 dark:text-white">
            {wo?.woNumber || 'Work order'}
            {selectedMachine && <span className="text-blue-600 dark:text-blue-400"> - {selectedMachine.name} ({selectedMachine.code})</span>}
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Product: <strong className="text-slate-700 dark:text-slate-300 font-semibold">{wo?.productName || '-'}</strong>{' '}
            <span className="text-blue-600 dark:text-blue-400 font-bold">[{wo?.productSku || '-'}]</span> • Target:{' '}
            <strong className="text-slate-700 dark:text-slate-300 font-semibold">{targetQty.toLocaleString()} {uom}</strong>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex flex-col">
            <label className="text-[10px] font-bold text-slate-500 dark:text-slate-400 tracking-wider mb-0.5 uppercase">ACTIVE WORK ORDER #</label>
            <select value={selectedWoId} onChange={(e) => setSelectedWoId(e.target.value)} className={selectCls}>
              {workOrders.map((w) => (
                <option key={w.id} value={w.id}>{w.woNumber} - {w.productSku} ({w.status})</option>
              ))}
            </select>
          </div>
          <div className="flex flex-col">
            <label className="text-[10px] font-bold text-slate-500 dark:text-slate-400 tracking-wider mb-0.5 uppercase">MACHINE TERMINAL</label>
            <select value={liveMachineId} onChange={(e) => handleMachineChange(e.target.value)} className={selectCls} disabled={!exec || exec.machines.length === 0}>
              {!liveMachineId && <option value="">Select machine</option>}
              {(exec?.machines || []).map((m) => (<option key={m.id} value={m.id}>{m.name} ({m.code})</option>))}
            </select>
          </div>
          <div className="flex flex-col">
            <label className="text-[10px] font-bold text-slate-500 dark:text-slate-400 tracking-wider mb-0.5 uppercase">OPERATOR</label>
            <div className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-[#1F3A5C] bg-slate-50 dark:bg-[#102237] text-slate-700 dark:text-slate-300 text-xs font-bold shadow-sm">
              {user?.username || '-'}
            </div>
          </div>
        </div>
      </div>

      {signedSuccess && (
        <div className="p-3 bg-emerald-500/10 border border-emerald-500/25 rounded-xl text-emerald-600 dark:text-emerald-400 text-xs font-bold flex items-center justify-between shadow-sm">
          <span className="flex items-center gap-2"><CheckCircle2 size={16} className="text-emerald-500" /> Electronic signature verified and recorded in the audit trail.</span>
          <button onClick={() => setSignedSuccess(false)} className="text-slate-400 hover:text-white"><X size={14} /></button>
        </div>
      )}

      {loadingExec && <div className="text-xs text-slate-500 flex items-center gap-2"><RefreshCw size={12} className="animate-spin" /> Loading steps...</div>}
      {execError && <div className="p-3 rounded-xl border border-rose-500/30 bg-rose-500/10 text-rose-600 text-xs font-bold flex items-center gap-2"><AlertTriangle size={14} /> {execError}</div>}

      {exec && steps.length === 0 && (
        <div className={`${card} p-6 text-center space-y-1`}>
          <Layers size={26} className="mx-auto text-slate-400" />
          <h2 className="text-sm font-bold text-slate-900 dark:text-white">No steps defined for this work order</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            No recipe is linked to {exec.workOrder.woNumber} and the product has no active recipe or routing in this plant. Ask a Production Manager to link a recipe.
          </p>
        </div>
      )}

      {exec && steps.length > 0 && activeStep && (
        <>
          {/* 2. PROCESS SEQUENCE */}
          <div className={`${card} p-3.5 space-y-3`}>
            <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-2 border-b border-slate-200 dark:border-[#1F3A5C] gap-2">
              <h2 className="text-xs font-bold text-slate-900 dark:text-white tracking-wide uppercase flex items-center gap-2">
                <Layers size={15} className="text-blue-500" />
                <span>PROCESS SEQUENCE - {recipeLabel} ({steps.length} OPERATIONS)</span>
              </h2>
              <div className="flex items-center gap-3 text-[11px] font-bold text-slate-600 dark:text-slate-300">
                <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-emerald-500" /> Signed</span>
                <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-blue-500 animate-pulse" /> Active</span>
                <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-slate-400" /> Queued</span>
              </div>
            </div>

            <div className="space-y-1.5 bg-slate-50 dark:bg-[#102237] p-2.5 rounded-lg border border-slate-200 dark:border-[#1F3A5C]">
              <div className="flex justify-between items-center text-xs font-bold">
                <span className="text-slate-800 dark:text-slate-200">Overall Batch Progress: <span className="text-blue-600 dark:text-blue-400">{currentGood.toLocaleString()}</span> / {targetQty.toLocaleString()} {uom}</span>
                <span className="text-blue-600 dark:text-blue-400 font-bold">{progressPct}%</span>
              </div>
              <div className="w-full bg-slate-200 dark:bg-[#142A45] h-2 rounded-full overflow-hidden">
                <div className="bg-blue-600 dark:bg-blue-500 h-full rounded-full transition-all duration-500" style={{ width: `${progressPct}%` }} />
              </div>
              <div className="flex flex-wrap justify-between items-center text-[11px] font-semibold text-slate-600 dark:text-slate-400 pt-0.5">
                <span>Steps signed: <strong className="text-slate-800 dark:text-white">{completed.length} / {steps.length}</strong></span>
                <span>Yield: <strong className="text-emerald-500 font-bold">{batchYield === null ? 'n/a' : `${batchYield}%`}</strong></span>
                <span>Active: <strong className="text-blue-600 dark:text-blue-400">Step {activeStep.stepNumber} ({activeStep.operationName})</strong></span>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-8 gap-2">
              {steps.map((s, idx) => {
                const st = stepStatus(s);
                const isSelected = idx === activeStepIndex;
                return (
                  <button type="button" key={s.stepNumber} onClick={() => setActiveStepIndex(idx)}
                    className={`p-2.5 rounded-lg border transition-all duration-150 cursor-pointer flex flex-col justify-between h-28 text-left active:scale-95 ${
                      isSelected ? 'bg-white dark:bg-[#174A7C] text-[#174A7C] dark:text-white shadow-md ring-1 ring-slate-200 dark:ring-[#F5A623]/40 border-blue-500 dark:border-transparent'
                        : st === 'COMPLETED' ? 'bg-emerald-500/10 dark:bg-emerald-950/20 border-emerald-500/30 hover:border-emerald-500/50'
                        : 'bg-slate-50 dark:bg-[#102237] border-slate-200 dark:border-[#1F3A5C] hover:bg-white/70 dark:hover:bg-[#142A45]'}`}>
                    <div className="flex items-center justify-between w-full">
                      <span className="px-1.5 rounded text-[10px] font-bold bg-slate-200 dark:bg-[#142A45] text-slate-600 dark:text-slate-300">Step {s.stepNumber}</span>
                      {st === 'COMPLETED' ? <CheckCircle2 size={13} className="text-emerald-500" />
                        : st === 'RUNNING' ? <span className="w-2 h-2 rounded-full bg-blue-500 animate-pulse" />
                        : <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />}
                    </div>
                    <span className="text-[11px] font-bold leading-tight line-clamp-2">{s.operationName}</span>
                    <div className="flex justify-between items-center text-[9px] font-mono border-t border-slate-200/50 dark:border-slate-700/50 pt-1">
                      <span className="font-semibold">{s.machineCode || '-'}</span>
                      <span className={st === 'COMPLETED' ? 'text-emerald-600 dark:text-emerald-400' : st === 'RUNNING' ? 'text-blue-600 dark:text-blue-300' : 'text-slate-500'}>
                        {st === 'COMPLETED' ? 'Signed' : st === 'RUNNING' ? 'Next' : 'Queued'}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 3. STEP CONTROLS & E-SIGNATURE */}
          <div className={`${card} p-3.5 space-y-2.5`}>
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-blue-500/10 border border-blue-500/25 flex items-center justify-center text-blue-500 flex-shrink-0"><PenTool size={16} /></div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-xs font-bold text-slate-900 dark:text-white uppercase tracking-tight">STEP {activeStep.stepNumber} EXECUTION CONTROLS &amp; E-SIGNATURE</h3>
                    <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider border ${
                      stepState === 'RUNNING' ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/25'
                        : stepState === 'PAUSED' ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/25'
                        : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-300 dark:border-slate-700'}`}>
                      TIMER: {stepState}
                    </span>
                    {stepStatus(activeStep) === 'COMPLETED' && <span className="px-2 py-0.5 rounded text-[10px] font-bold border bg-emerald-500/10 text-emerald-600 border-emerald-500/25">SIGNED</span>}
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    {activeStep.operationName}
                    {activeStep.machineCode && <> on <strong className="text-slate-800 dark:text-slate-200 font-semibold">{activeStep.machineName || activeStep.machineCode} ({activeStep.machineCode})</strong></>}
                    {activeStep.signoffRole && <> • sign-off role: {activeStep.signoffRole}</>}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-[#102237] border border-slate-200 dark:border-[#1F3A5C] text-xs font-bold text-slate-700 dark:text-slate-200 shadow-inner">
                  <Clock size={13} className="text-blue-500" /><span>Elapsed: {formatElapsed(elapsedSeconds)}</span>
                </div>
                <button onClick={() => setStepState((p) => (p === 'RUNNING' ? 'PAUSED' : 'RUNNING'))}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-[#142A45] hover:bg-[#102237] text-white border border-[#1F3A5C] rounded text-xs font-bold transition shadow-sm cursor-pointer active:scale-95">
                  {stepState === 'PAUSED' ? <Play size={13} /> : <Pause size={13} className="text-[#F5A623]" />}
                  <span>{stepState === 'PAUSED' ? 'Resume Timer' : 'Pause Timer'}</span>
                </button>
                <button onClick={() => setStepState('STOPPED')}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-[#142A45] hover:bg-[#102237] text-slate-200 border border-slate-700/80 rounded text-xs font-bold transition shadow-sm cursor-pointer active:scale-95">
                  <Square size={13} fill="currentColor" className="text-slate-300" /><span>Stop Timer</span>
                </button>
                <button onClick={triggerSignAndComplete} disabled={stepStatus(activeStep) === 'COMPLETED'}
                  className={`flex items-center gap-1.5 px-3.5 py-1.5 rounded text-xs font-bold transition shadow-sm cursor-pointer active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed ${
                    unverifiedComponent ? 'bg-amber-600 hover:bg-amber-500 text-white' : 'bg-blue-600 hover:bg-blue-500 text-white'}`}>
                  {unverifiedComponent ? (<><QrCode size={13} /><span>Verify 2D QR &amp; Sign</span></>) : (<><PenTool size={13} /><span>Sign &amp; Complete Step</span></>)}
                </button>
              </div>
            </div>
            {activeStep.verification && (
              <div className="text-xs text-slate-500 dark:text-slate-400 pt-1 border-t border-slate-200 dark:border-[#1F3A5C]">
                <span className="text-blue-500 font-bold">ⓘ</span> Verification required: <strong className="text-slate-700 dark:text-slate-300">{activeStep.verification}</strong>
              </div>
            )}
          </div>

          {/* 4. LIVE MACHINE READINGS (PLC Connect) */}
          <div className={`${card} p-3.5 space-y-3`}>
            <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-2 border-b border-slate-200 dark:border-[#1F3A5C] gap-2">
              <div className="flex items-center gap-2">
                <div className="w-7 h-7 rounded-lg bg-blue-500/10 border border-blue-500/25 flex items-center justify-center text-blue-500"><Thermometer size={15} /></div>
                <div>
                  <h3 className="text-xs font-bold text-slate-900 dark:text-white uppercase tracking-tight">Live Machine Readings</h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    From PLC Connect tags mapped to {selectedMachine ? `${selectedMachine.name} (${selectedMachine.code})` : 'the selected machine'}.
                  </p>
                </div>
              </div>
              {activeStep.cpp && (
                <span className="px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-[#102237] border border-slate-200 dark:border-[#1F3A5C] text-[11px] font-bold text-slate-700 dark:text-slate-300">
                  Recipe CPP: {activeStep.cpp}
                </span>
              )}
            </div>

            {liveError && <div className="text-xs text-rose-600 font-bold flex items-center gap-2"><AlertTriangle size={13} /> {liveError}</div>}
            {!liveError && liveTags.length === 0 && (
              <div className="text-xs text-slate-500 dark:text-slate-400 py-2">
                No live data: no PLC tags are mapped to this machine, or the connection is disabled. An Administrator can map tags in Administration, PLC Connect.
              </div>
            )}
            {liveTags.length > 0 && (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {liveTags.map((t) => {
                  const bad = t.quality !== 'GOOD';
                  return (
                    <div key={t.id} className="bg-slate-50 dark:bg-[#102237] p-3 rounded-lg border border-slate-200 dark:border-[#1F3A5C] space-y-1.5">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-mono font-bold text-blue-600 dark:text-blue-400 truncate">{t.name}</span>
                        <div className="flex items-center gap-1">
                          {t.simulated && <span className="px-1.5 rounded text-[9px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-400 border border-amber-500/30">SIM</span>}
                          <span className={`px-1.5 rounded text-[9px] font-bold border ${bad ? 'bg-rose-500/10 text-rose-600 border-rose-500/30' : 'bg-emerald-500/10 text-emerald-600 border-emerald-500/30'}`}>{t.quality}</span>
                        </div>
                      </div>
                      {t.mesParameter && <span className="text-xs font-semibold text-slate-700 dark:text-slate-300 block">{t.mesParameter}</span>}
                      <span className="text-2xl font-bold text-slate-900 dark:text-white tracking-tight">
                        {formatValue(t.value)} <span className="text-sm font-semibold text-slate-500">{t.unit}</span>
                      </span>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400">
                        {t.connection} • {t.timestamp ? new Date(t.timestamp).toLocaleTimeString() : 'no reading yet'}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            {liveTags.some((t) => t.simulated) && (
              <p className="text-[11px] text-amber-700 dark:text-amber-400 font-semibold">Simulated values (test mode): not real machine data and not used for records.</p>
            )}
          </div>

          {/* 5. INSTRUCTIONS & BOM */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
            <div className={`lg:col-span-7 ${card} p-3.5 space-y-3`}>
              <div className="flex items-center justify-between pb-2 border-b border-slate-200 dark:border-[#1F3A5C]">
                <div className="flex items-center gap-2">
                  <FileCheck size={15} className="text-blue-500" />
                  <h3 className="text-xs font-bold text-slate-900 dark:text-white uppercase tracking-tight">STEP {activeStep.stepNumber} INSTRUCTIONS</h3>
                </div>
                <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold border bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/25">
                  {[activeStep.workCenter, activeStep.operationCode].filter(Boolean).join(' / ') || '-'}
                </span>
              </div>
              <div className="p-3 bg-slate-50 dark:bg-[#102237] border border-slate-200 dark:border-[#1F3A5C] rounded-lg">
                <span className="text-[11px] font-bold text-blue-600 dark:text-blue-400 uppercase tracking-wide">{activeStep.operationName}</span>
                <p className="text-xs font-semibold text-slate-800 dark:text-slate-100 leading-relaxed mt-1">
                  {activeStep.instruction || 'No written instruction is recorded for this operation (routing only).'}
                </p>
              </div>
              <div className="flex justify-between items-center text-[11px] font-semibold text-slate-500 dark:text-slate-400 pt-2 border-t border-slate-200 dark:border-[#1F3A5C]">
                <span className="flex items-center gap-1.5"><ShieldCheck size={14} /> Source: {exec.source === 'RECIPE' ? 'master recipe' : exec.source === 'ROUTING' ? 'routing' : 'none'}</span>
                <span className="font-mono">Machine: {activeStep.machineCode || '-'}</span>
              </div>
            </div>

            <div className={`lg:col-span-5 ${card} p-3.5 space-y-3`}>
              <div className="flex items-center justify-between pb-2 border-b border-slate-200 dark:border-[#1F3A5C]">
                <div className="flex items-center gap-2">
                  <Box size={15} className="text-blue-500" />
                  <h3 className="text-xs font-bold text-slate-900 dark:text-white uppercase tracking-tight">STEP MATERIALS (BOM)</h3>
                </div>
                <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400">{activeStep.components.length} component(s)</span>
              </div>
              {activeStep.components.length === 0 && (
                <p className="text-xs text-slate-500 dark:text-slate-400">No recipe component is tied to this step, so no container scan is required.</p>
              )}
              <div className="space-y-2">
                {activeStep.components.map((c) => {
                  const ok = isVerified(c.componentCode);
                  return (
                    <div key={c.componentCode} className={`p-2.5 rounded-lg border flex items-center justify-between ${ok ? 'bg-emerald-500/5 border-emerald-500/30' : 'bg-slate-50 dark:bg-[#102237] border-slate-200 dark:border-[#1F3A5C]'}`}>
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-bold text-slate-900 dark:text-white">{c.componentCode} {c.componentName}</span>
                          {ok && <span className="px-1.5 rounded text-[9px] font-bold bg-emerald-500/20 text-emerald-600 border border-emerald-500/30 flex items-center gap-0.5"><Check size={10} /> SCANNED</span>}
                        </div>
                        <span className="text-[10px] text-slate-500 dark:text-slate-400 block mt-0.5">{c.componentType || 'Component'}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        {c.quantity !== null && <span className="text-xs font-bold bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/25 px-2 py-0.5 rounded whitespace-nowrap">{c.quantity} {c.uom}</span>}
                        {!ok ? (
                          <button type="button" onClick={() => { setActiveScanningComponent(c.componentCode); setShowQrScanner(true); }}
                            className="flex items-center gap-1 px-2.5 py-1 bg-amber-600 hover:bg-amber-500 text-white rounded text-[11px] font-bold shadow-sm cursor-pointer active:scale-95">
                            <QrCode size={12} /><span>Scan</span>
                          </button>
                        ) : (
                          <button type="button" onClick={() => setVerifiedComponents((p) => ({ ...p, [c.componentCode.toUpperCase()]: false }))}
                            className="text-[9px] text-slate-400 hover:text-slate-200 underline cursor-pointer">Re-scan</button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </>
      )}

      {/* 6. OUTPUT COUNTERS */}
      {wo && (
        <div className={`${card} p-3 flex flex-col lg:flex-row justify-between items-center gap-3`}>
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-blue-500/10 border border-blue-500/25 flex items-center justify-center text-blue-500 flex-shrink-0"><Activity size={18} /></div>
            <div>
              <h4 className="text-xs font-bold text-slate-900 dark:text-white uppercase tracking-wider">PRODUCTION OUTPUT</h4>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                {wo.woNumber} • {wo.productSku} • Yield: <strong className="text-emerald-500">{batchYield === null ? 'n/a' : `${batchYield}%`}</strong> • Remaining: <strong>{remainingQty.toLocaleString()} {uom}</strong>
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3 flex-wrap justify-center">
            <div className="bg-emerald-500/10 border border-emerald-500/30 rounded-xl px-5 py-2 text-center min-w-[110px]">
              <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300 uppercase tracking-widest block">GOOD</span>
              <span className="text-2xl font-bold text-emerald-600 dark:text-emerald-400 block">{currentGood.toLocaleString()}</span>
            </div>
            <div className="bg-rose-500/10 border border-rose-500/30 rounded-xl px-5 py-2 text-center min-w-[100px]">
              <span className="text-[10px] font-bold text-rose-700 dark:text-rose-300 uppercase tracking-widest block">SCRAP</span>
              <span className="text-2xl font-bold text-rose-600 dark:text-rose-400 block">{currentScrap.toLocaleString()}</span>
            </div>
            <div className="flex items-end gap-2">
              <label className="text-[10px] font-bold text-slate-500 uppercase">Good
                <input type="number" min="0" value={goodInput} onChange={(e) => setGoodInput(e.target.value)} className={`${selectCls} block w-20 mt-0.5`} />
              </label>
              <label className="text-[10px] font-bold text-slate-500 uppercase">Scrap
                <input type="number" min="0" value={scrapInput} onChange={(e) => setScrapInput(e.target.value)} className={`${selectCls} block w-20 mt-0.5`} />
              </label>
              <button onClick={handleRecordOutput} disabled={recording || !exec}
                className="px-3 py-1.5 rounded-lg text-xs font-bold bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50 cursor-pointer active:scale-95">
                {recording ? 'Saving...' : 'Record output'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 7. E-SIGNATURE MODAL */}
      {showSignModal && activeStep && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 overflow-y-auto">
          <div className="relative bg-white dark:bg-[#142A45] border-2 border-[#174A7C]/25 dark:border-[#174A7C]/35 rounded-xl max-w-md w-full shadow-2xl overflow-hidden my-auto">
            <div className="p-3.5 border-b border-slate-200 dark:border-[#1F3A5C] flex items-center justify-between bg-slate-50 dark:bg-[#102237]">
              <div className="flex items-center gap-2 text-slate-900 dark:text-white font-bold text-sm"><Lock size={15} className="text-blue-500" /><span>21 CFR Part 11 Electronic Signature</span></div>
              <button onClick={() => setShowSignModal(false)} className="text-slate-400 hover:text-slate-700 dark:hover:text-white p-1 cursor-pointer"><X size={15} /></button>
            </div>
            <form onSubmit={handleSignSubmit} className="p-4 space-y-3.5">
              <div className="p-2.5 bg-blue-500/10 border border-blue-500/20 rounded-lg text-xs text-slate-700 dark:text-slate-300">
                <span className="font-bold text-blue-600 dark:text-blue-400 block mb-0.5">Sign &amp; complete step {activeStep.stepNumber}:</span>
                {activeStep.operationName}{activeStep.machineCode ? ` on ${activeStep.machineCode}` : ''}. Your password is verified by the server; if it is wrong the step is not completed.
              </div>
              {signError && <div className="p-2 bg-rose-500/10 border border-rose-500/25 rounded-lg text-rose-600 dark:text-rose-400 text-xs font-bold flex items-center gap-2"><X size={14} /> {signError}</div>}
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">Username</label>
                <input type="text" required value={signUsername} onChange={(e) => setSignUsername(e.target.value)} className="w-full bg-slate-50 dark:bg-[#102237] border border-slate-200 dark:border-[#1F3A5C] rounded-lg px-3 py-1.5 text-xs font-bold text-slate-900 dark:text-white focus:outline-none focus:border-blue-500" />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">Password</label>
                <input type="password" required autoFocus value={signPassword} onChange={(e) => setSignPassword(e.target.value)} className="w-full bg-slate-50 dark:bg-[#102237] border border-slate-200 dark:border-[#1F3A5C] rounded-lg px-3 py-1.5 text-xs font-bold text-slate-900 dark:text-white focus:outline-none focus:border-blue-500" />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">Meaning of signature</label>
                <input type="text" required value={signReason} onChange={(e) => setSignReason(e.target.value)} className="w-full bg-slate-50 dark:bg-[#102237] border border-slate-200 dark:border-[#1F3A5C] rounded-lg px-3 py-1.5 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-blue-500" />
              </div>
              <div className="flex justify-end gap-2 pt-2 border-t border-slate-200 dark:border-[#1F3A5C]">
                <button type="button" onClick={() => setShowSignModal(false)} className="px-3.5 py-1.5 rounded-lg text-xs font-semibold text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-[#102237] cursor-pointer">Cancel</button>
                <button type="submit" disabled={isSigning} className="px-4 py-1.5 rounded-lg text-xs font-bold bg-blue-600 hover:bg-blue-500 text-white flex items-center gap-1.5 shadow-sm cursor-pointer disabled:opacity-50 active:scale-95">
                  {isSigning ? <RefreshCw size={13} className="animate-spin" /> : <PenTool size={13} />}<span>Authenticate &amp; Sign</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 8. POKA-YOKE QR SCANNER */}
      {showQrScanner && (
        <QrScannerModal
          title="Container 2D QR Verification (Poka-Yoke)"
          subtitle={`Scan the container for ${activeScanningComponent || 'the component'} to unlock sign-off`}
          expectedSku={activeScanningComponent || undefined}
          sampleCodes={activeStep?.components.map((c) => ({ label: `${c.componentCode} ${c.componentName}`.trim(), code: c.componentCode, json: c.componentCode })) || []}
          onScan={(code) => { if (handleComponentQrScan(code)) setShowQrScanner(false); }}
          onClose={() => { setShowQrScanner(false); setActiveScanningComponent(null); }}
        />
      )}
    </div>
  );
}
