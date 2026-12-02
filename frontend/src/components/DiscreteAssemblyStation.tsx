/**
 * ============================================================================
 * DISCRETE SERIALIZED ASSEMBLY WORKSTATION
 * ============================================================================
 * @module DiscreteAssemblyStation
 * @description Data-driven serialized assembly terminal for discrete work orders.
 * Every value on this page comes from the database:
 *   - stations, instructions, CPPs, BOM -> GET /work-orders/:id/execution
 *   - serialized units & status         -> GET /inventory/serialized-units?workOrderId=:id
 *   - per-unit completed operations     -> GET /inventory/serialized-units/:sn/genealogy
 *   - live counters & yield             -> GET /inventory/work-orders/:id/metrics
 *   - station sign-off (dual e-sign)    -> POST /inventory/serialized-units/:sn/operation-complete
 *   - unit scrap                        -> POST /inventory/serialized-units/:sn/scrap
 *   - batch closure (supervisor auth)   -> POST /inventory/work-orders/:id/close-batch
 *
 * @compliance IATF 16949 Section 8.5.2 Traceability, FDA 21 CFR Part 11, GAMP 5
 */

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useShopfloorStore } from '../context/shopfloorStore';
import { getApiUrl } from '../config';
import {
  CheckCircle2, Activity, FileCheck, Database, Lock, QrCode, Scan, ShieldCheck,
  CheckSquare, PenTool, Check, AlertTriangle, Camera, Layers, Clock, Play, Pause, Square, X, RefreshCw,
} from 'lucide-react';
import QrScannerModal from './QrScannerModal';

export interface DiscreteAssemblyProps {
  workOrder: any;
  workOrders: any[];
  onSelectWorkOrder: (woId: string) => void;
  currentUser?: any;
}
export type AutomotiveSeatAssemblyProps = DiscreteAssemblyProps;

interface BomComponent {
  componentCode: string;
  componentName: string;
  componentType: string;
  quantity: number | null;
  uom: string;
}

interface ExecStep {
  stepNumber: number;
  operationNo: number;
  operationCode: string;
  operationName: string;
  machineCode: string;
  machineId: string | null;
  machineName: string;
  workCenter: string;
  instruction: string;
  verification: string;
  signoffRole: string;
  cpp: string;
  components: BomComponent[];
}

interface ExecPayload {
  workOrder: {
    id: string; woNumber: string; status: string; productSku: string; productName: string;
    uom: string; targetQuantity: number; completedQuantity: number; scrapQuantity: number;
  };
  recipe: { code: string; name: string; version: string; plannedYieldPct: number } | null;
  source: 'RECIPE' | 'ROUTING' | 'NONE';
  steps: ExecStep[];
  bom: BomComponent[];
  machines: Array<{ id: string; code: string; name: string }>;
}

interface SerializedUnit {
  id: string;
  serial_number: string;
  status: string;
  current_operation_no: number;
  current_work_center: string | null;
  warehouse_location: string | null;
}

export default function DiscreteAssemblyStation({
  workOrder,
  workOrders,
  onSelectWorkOrder,
  currentUser,
}: DiscreteAssemblyProps) {
  const { token } = useShopfloorStore();
  const authHeaders = useMemo(
    () => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }),
    [token],
  );

  // Server data
  const [exec, setExec] = useState<ExecPayload | null>(null);
  const [loadingExec, setLoadingExec] = useState(true);
  const [execError, setExecError] = useState('');

  const [units, setUnits] = useState<SerializedUnit[]>([]);
  const [loadingUnits, setLoadingUnits] = useState(true);
  const [activeSerialNo, setActiveSerialNo] = useState('');
  const [completedOpNos, setCompletedOpNos] = useState<number[]>([]);

  const [goodQty, setGoodQty] = useState<number>(Number(workOrder?.completedQuantity ?? 0));
  const [scrapQty, setScrapQty] = useState<number>(Number(workOrder?.scrapQuantity ?? 0));
  const [targetQty, setTargetQty] = useState<number>(Number(workOrder?.targetQuantity ?? 0));
  const [isBatchClosed, setIsBatchClosed] = useState<boolean>(workOrder?.status === 'COMPLETED');

  // Station execution state (per active unit)
  const [activeStationIdx, setActiveStationIdx] = useState(0);
  const [stepState, setStepState] = useState<'RUNNING' | 'PAUSED' | 'STOPPED'>('RUNNING');
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  const [verifiedParts, setVerifiedParts] = useState<Record<string, boolean>>({});
  const [inspected, setInspected] = useState(false);
  const [operatorSig, setOperatorSig] = useState(currentUser?.name || currentUser?.username || '');
  const [verifierSig, setVerifierSig] = useState('');
  const [verifierUsername, setVerifierUsername] = useState('');
  const [verifierPassword, setVerifierPassword] = useState('');

  const [barcodeInput, setBarcodeInput] = useState('');
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [showQrModal, setShowQrModal] = useState(false);
  const [activeScanTarget, setActiveScanTarget] = useState<string | null>(null);
  const [isSavingDb, setIsSavingDb] = useState(false);

  // Scrap modal
  const [showScrapModal, setShowScrapModal] = useState(false);
  const [scrapReason, setScrapReason] = useState('DEFECT_MECHANISM');
  const [scrapNotes, setScrapNotes] = useState('');
  const [isSubmittingScrap, setIsSubmittingScrap] = useState(false);

  // Batch close modal
  const [showCloseBatchModal, setShowCloseBatchModal] = useState(false);
  const [closeSupervisorUsername, setCloseSupervisorUsername] = useState('');
  const [closeSupervisorPassword, setCloseSupervisorPassword] = useState('');
  const [closeSupervisorSig, setCloseSupervisorSig] = useState('');
  const [isClosingBatch, setIsClosingBatch] = useState(false);
  const [batchCloseError, setBatchCloseError] = useState<string | null>(null);

  const woId = workOrder?.id || '';

  // ------------------------------------------------------------------ Load execution, metrics, serialized units
  const fetchMetrics = useCallback(async () => {
    if (!token || !woId) return;
    try {
      const res = await fetch(getApiUrl(`/inventory/work-orders/${woId}/metrics`), { headers: authHeaders });
      if (res.ok) {
        const data = await res.json();
        setGoodQty(Number(data.completedQuantity ?? 0));
        setScrapQty(Number(data.scrapQuantity ?? 0));
        setTargetQty(Number(data.targetQuantity ?? 0));
        setIsBatchClosed(data.status === 'COMPLETED' || data.status === 'CLOSED');
      }
    } catch { /* non-blocking */ }
  }, [token, woId, authHeaders]);

  const fetchUnits = useCallback(async (keepSerial?: string) => {
    if (!token || !woId) return;
    setLoadingUnits(true);
    try {
      const res = await fetch(getApiUrl(`/inventory/serialized-units?workOrderId=${encodeURIComponent(woId)}`), { headers: authHeaders });
      if (!res.ok) throw new Error(`Could not load serialized units (${res.status})`);
      const data = await res.json();
      const list: SerializedUnit[] = Array.isArray(data) ? data : [];
      setUnits(list);
      setActiveSerialNo((prev) => {
        const desired = keepSerial || prev;
        if (desired && list.some((u) => u.serial_number === desired)) return desired;
        const firstActive = list.find((u) => u.status === 'UNDER_ASSEMBLY' || u.status === 'IN_PROGRESS') || list[0];
        return firstActive?.serial_number || '';
      });
    } catch {
      setUnits([]);
    } finally {
      setLoadingUnits(false);
    }
  }, [token, woId, authHeaders]);

  useEffect(() => {
    if (!token || !woId) return;
    let cancelled = false;
    setLoadingExec(true);
    setExecError('');
    fetch(getApiUrl(`/work-orders/${woId}/execution`), { headers: authHeaders })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Could not load work order execution (${res.status})`);
        return res.json();
      })
      .then((data: ExecPayload) => {
        if (!cancelled) setExec(data);
      })
      .catch((e: any) => {
        if (!cancelled) { setExecError(e.message || 'Could not load work order'); setExec(null); }
      })
      .finally(() => { if (!cancelled) setLoadingExec(false); });
    fetchMetrics();
    fetchUnits();
    return () => { cancelled = true; };
  }, [token, woId, authHeaders, fetchMetrics, fetchUnits]);

  // ------------------------------------------------------------------ Load genealogy for active serial unit
  const fetchGenealogy = useCallback(async (sn: string) => {
    if (!token || !sn) { setCompletedOpNos([]); return; }
    try {
      const res = await fetch(getApiUrl(`/inventory/serialized-units/${encodeURIComponent(sn)}/genealogy`), { headers: authHeaders });
      if (!res.ok) { setCompletedOpNos([]); return; }
      const data = await res.json();
      const ops = new Set<number>();
      for (const item of (data?.how || [])) {
        if (item?.operationNo) ops.add(Number(item.operationNo));
      }
      setCompletedOpNos(Array.from(ops));
    } catch {
      setCompletedOpNos([]);
    }
  }, [token, authHeaders]);

  useEffect(() => {
    fetchGenealogy(activeSerialNo);
    setVerifiedParts({});
    setInspected(false);
    setVerifierPassword('');
    setFeedback(null);
    setElapsedSeconds(0);
    setStepState('RUNNING');
  }, [activeSerialNo, fetchGenealogy]);

  // ------------------------------------------------------------------ Derived stations & progress
  const steps = exec?.steps || [];
  const activeUnit = useMemo(() => units.find((u) => u.serial_number === activeSerialNo) || null, [units, activeSerialNo]);

  const opNoForStep = (s: ExecStep) => (s.operationNo >= 10 ? s.operationNo : s.stepNumber * 10);

  const stationStatuses = useMemo(() => {
    const map: Record<number, 'COMPLETED' | 'IN_PROGRESS' | 'LOCKED'> = {};
    const unitFinished = activeUnit && (activeUnit.status === 'FINISHED_INVENTORY' || activeUnit.status === 'DISPATCHED');
    const unitRejected = activeUnit && (activeUnit.status === 'REJECTED' || activeUnit.status === 'QUARANTINE');
    const currentOp = Number(activeUnit?.current_operation_no ?? 10);
    let foundOpen = false;
    for (const s of steps) {
      const opNo = opNoForStep(s);
      if (unitFinished || completedOpNos.includes(opNo) || currentOp > opNo) {
        map[s.stepNumber] = 'COMPLETED';
      } else if (!foundOpen && !unitRejected) {
        map[s.stepNumber] = 'IN_PROGRESS';
        foundOpen = true;
      } else {
        map[s.stepNumber] = 'LOCKED';
      }
    }
    return map;
  }, [steps, activeUnit, completedOpNos]);

  // Keep activeStationIdx pointing to the current IN_PROGRESS station when unit or genealogy changes
  useEffect(() => {
    if (!steps.length) return;
    const openIdx = steps.findIndex((s) => stationStatuses[s.stepNumber] === 'IN_PROGRESS');
    setActiveStationIdx(openIdx !== -1 ? openIdx : Math.max(steps.length - 1, 0));
  }, [activeSerialNo, steps.length, activeUnit?.current_operation_no, completedOpNos]);

  // Reset per-station inputs when switching station
  useEffect(() => {
    setVerifiedParts({});
    setInspected(false);
    setVerifierPassword('');
    setElapsedSeconds(0);
    setStepState('RUNNING');
  }, [activeStationIdx]);

  // Elapsed timer
  useEffect(() => {
    if (stepState !== 'RUNNING') return;
    const t = setInterval(() => setElapsedSeconds((p) => p + 1), 1000);
    return () => clearInterval(t);
  }, [stepState]);

  const activeStep: ExecStep | undefined = steps[activeStationIdx];
  const currentStationState = activeStep ? (stationStatuses[activeStep.stepNumber] || 'LOCKED') : 'LOCKED';

  // Required scan items: BOM components for the step, or the active unit serial on a final serial-scan step
  const requiredComponents = useMemo(() => {
    if (!activeStep) return [];
    if (activeStep.components.length > 0) {
      return activeStep.components.map((c) => ({ code: c.componentCode, name: c.componentName || c.componentCode }));
    }
    if (activeSerialNo && /serial/i.test(activeStep.instruction)) {
      return [{ code: activeSerialNo, name: 'Completed unit serial number' }];
    }
    return [];
  }, [activeStep, activeSerialNo]);

  const verifiedCount = requiredComponents.filter((c) => verifiedParts[c.code.toUpperCase()]).length;
  const isAllComponentsVerified = verifiedCount === requiredComponents.length;
  const completedStationCount = steps.filter((s) => stationStatuses[s.stepNumber] === 'COMPLETED').length;
  const unitProgressPct = steps.length > 0 ? Math.round((completedStationCount / steps.length) * 100) : 0;

  const totalProduced = goodQty + scrapQty;
  const batchYield = totalProduced > 0 ? ((goodQty / totalProduced) * 100).toFixed(1) : null;
  const remainingQty = Math.max(0, targetQty - goodQty);
  const recipeLabel = exec?.recipe ? `${exec.recipe.code} Rev ${exec.recipe.version}` : exec?.source === 'ROUTING' ? 'Routing' : 'No recipe';

  const canSignOff =
    Boolean(activeUnit && activeStep) &&
    currentStationState === 'IN_PROGRESS' &&
    isAllComponentsVerified &&
    inspected &&
    verifierUsername.trim().length > 0 &&
    verifierPassword.length > 0;

  const formatElapsed = (sec: number) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;

  // ------------------------------------------------------------------ Handlers
  const handleVerifyCode = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    let candidate = trimmed;
    try {
      const parsed = JSON.parse(trimmed);
      candidate = String(parsed?.sku || parsed?.code || parsed?.serial || parsed?.serialNumber || trimmed);
    } catch { /* plain text */ }
    const upper = candidate.toUpperCase();
    const matched = requiredComponents.find(
      (c) => upper === c.code.toUpperCase() || upper.includes(c.code.toUpperCase()),
    );
    if (!matched) {
      setFeedback({ type: 'error', message: `Barcode "${candidate}" does not match any required component for this station.` });
      return false;
    }
    setVerifiedParts((prev) => ({ ...prev, [matched.code.toUpperCase()]: true }));
    setBarcodeInput('');
    setFeedback({ type: 'success', message: `Verified: ${matched.name} (${matched.code}).` });
    return true;
  };

  const handleCompleteStation = async () => {
    if (!activeStep || !activeUnit) return;
    if (currentStationState !== 'IN_PROGRESS') return;

    if (!isAllComponentsVerified) {
      const unverified = requiredComponents.find((c) => !verifiedParts[c.code.toUpperCase()]);
      setActiveScanTarget(unverified ? unverified.code : null);
      setShowQrModal(true);
      setFeedback({ type: 'error', message: `Poka-Yoke: scan ${unverified?.name || 'component'} (${unverified?.code || ''}) before signing off.` });
      return;
    }
    if (!inspected) {
      setFeedback({ type: 'error', message: 'Confirm the physical inspection checklist before signing off.' });
      return;
    }
    if (!verifierUsername.trim() || !verifierPassword) {
      setFeedback({ type: 'error', message: 'A second person (verifier) must enter their username and password to sign off this station.' });
      return;
    }

    const opNo = opNoForStep(activeStep);
    const isFinalStep = activeStationIdx === steps.length - 1;
    const componentsPayload = requiredComponents.length > 0
      ? requiredComponents.map((c) => ({ code: c.code, name: c.name }))
      : [{ code: activeUnit.serial_number, name: activeStep.operationName }];

    setIsSavingDb(true);
    setFeedback(null);
    try {
      const res = await fetch(getApiUrl(`/inventory/serialized-units/${encodeURIComponent(activeUnit.serial_number)}/operation-complete`), {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          operationNo: opNo,
          operationName: activeStep.operationName,
          workCenter: activeStep.workCenter || activeStep.operationCode,
          machineId: activeStep.machineCode || activeStep.operationCode,
          isFinalStep,
          components: componentsPayload,
          operatorUsername: currentUser?.username || '',
          operatorSignature: operatorSig.trim() || currentUser?.name || currentUser?.username || '',
          inspectorUsername: verifierUsername.trim(),
          inspectorPassword: verifierPassword,
          inspectorSignature: verifierSig.trim() || verifierUsername.trim(),
          inspectionText: activeStep.instruction || activeStep.operationName,
          parameters: {
            workCenter: activeStep.workCenter,
            cpp: activeStep.cpp || undefined,
          },
        }),
      });

      const resData = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFeedback({ type: 'error', message: resData?.message ? String(resData.message) : `Sign-off rejected (${res.status}). Station was NOT completed.` });
        return;
      }

      setVerifierPassword('');
      setFeedback({
        type: 'success',
        message: isFinalStep
          ? `Unit ${activeUnit.serial_number} completed final station and certified.`
          : `Station ${activeStep.stepNumber} (${activeStep.operationName}) signed and saved.`,
      });
      await Promise.all([
        fetchGenealogy(activeUnit.serial_number),
        fetchUnits(activeUnit.serial_number),
        fetchMetrics(),
      ]);
    } catch {
      setFeedback({ type: 'error', message: 'Could not reach the server. Station was NOT completed.' });
    } finally {
      setIsSavingDb(false);
    }
  };

  const handleScrapSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !activeUnit) return;
    setIsSubmittingScrap(true);
    try {
      const res = await fetch(getApiUrl(`/inventory/serialized-units/${encodeURIComponent(activeUnit.serial_number)}/scrap`), {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ reason: scrapReason, notes: scrapNotes }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFeedback({ type: 'error', message: data?.message || `Could not scrap unit (${res.status}).` });
        return;
      }
      setShowScrapModal(false);
      setScrapNotes('');
      setFeedback({ type: 'error', message: `Unit ${activeUnit.serial_number} marked as REJECTED / SCRAP (${scrapReason}).` });
      await Promise.all([fetchUnits(activeUnit.serial_number), fetchMetrics()]);
    } finally {
      setIsSubmittingScrap(false);
    }
  };

  const handleCloseBatchSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !woId) return;
    setIsClosingBatch(true);
    setBatchCloseError(null);
    try {
      const res = await fetch(getApiUrl(`/inventory/work-orders/${woId}/close-batch`), {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          supervisorUsername: closeSupervisorUsername.trim(),
          supervisorPassword: closeSupervisorPassword,
          supervisorSignature: closeSupervisorSig.trim() || closeSupervisorUsername.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setBatchCloseError(data?.message || `Batch closure rejected (${res.status}).`);
        return;
      }
      setIsBatchClosed(true);
      setCloseSupervisorPassword('');
      setShowCloseBatchModal(false);
      setFeedback({ type: 'success', message: `Work order ${exec?.workOrder.woNumber || workOrder?.woNumber} closed and certified.` });
      fetchMetrics();
    } catch (err: any) {
      setBatchCloseError(err?.message || 'Could not reach the server.');
    } finally {
      setIsClosingBatch(false);
    }
  };

  const card = 'bg-white dark:bg-[#142A45] border-2 border-[#174A7C]/25 dark:border-[#174A7C]/35 rounded-xl shadow-sm';
  const selectCls = 'bg-slate-50 dark:bg-[#102237] border border-slate-200 dark:border-[#1F3A5C] text-slate-900 dark:text-white text-xs font-bold rounded-lg px-2.5 py-1.5 focus:outline-none focus:border-blue-500 cursor-pointer shadow-sm';

  return (
    <div className="space-y-2.5 font-sans">
      {/* 1. HEADER & SELECTORS */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
        <div className="flex flex-col justify-start items-start text-left">
          <div className="flex flex-wrap items-center gap-2 mb-1">
            <span className="px-2 py-0.5 rounded text-[10px] font-bold border bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/25">
              DISCRETE ASSEMBLY STATION
            </span>
            <span className="px-2 py-0.5 rounded text-[10px] font-bold border bg-slate-100 dark:bg-[#102237] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-[#1F3A5C]">
              {recipeLabel}
            </span>
            {steps.length > 0 && (
              <span className="px-2 py-0.5 rounded text-[10px] font-bold border bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/25">
                {steps.length}-STATION INTERLOCK
              </span>
            )}
          </div>

          <h1 className="text-lg font-bold tracking-tight text-slate-900 dark:text-white">
            {activeStep
              ? `${activeStep.operationCode || `ST-${activeStep.stepNumber}`}: ${activeStep.operationName}`
              : (exec?.workOrder.woNumber || workOrder?.woNumber || 'Discrete Work Order')}
          </h1>

          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Product: <strong className="text-slate-700 dark:text-slate-300 font-semibold">{exec?.workOrder.productName || workOrder?.productName || '-'}</strong>{' '}
            <span className="text-blue-600 dark:text-blue-400 font-bold">[{exec?.workOrder.productSku || workOrder?.productSku || '-'}]</span> • Target:{' '}
            <strong className="text-slate-700 dark:text-slate-300 font-semibold">{targetQty.toLocaleString()} {exec?.workOrder.uom || 'PCS'}</strong>
            {activeUnit && <> • Unit: <strong className="text-slate-800 dark:text-slate-200">{activeUnit.serial_number}</strong> ({activeUnit.status})</>}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex flex-col">
            <label className="text-[10px] font-bold text-slate-500 dark:text-slate-400 tracking-wider mb-0.5 uppercase">ACTIVE WORK ORDER #</label>
            <select value={woId} onChange={(e) => onSelectWorkOrder(e.target.value)} className={selectCls}>
              {workOrders.map((wo) => (
                <option key={wo.id} value={wo.id}>{wo.woNumber} - {wo.productSku} ({wo.status})</option>
              ))}
            </select>
          </div>

          <div className="flex flex-col">
            <label className="text-[10px] font-bold text-slate-500 dark:text-slate-400 tracking-wider mb-0.5 uppercase">
              SERIAL UNIT ({units.length})
            </label>
            <select
              value={activeSerialNo}
              onChange={(e) => setActiveSerialNo(e.target.value)}
              disabled={units.length === 0}
              className={selectCls}
            >
              {units.length === 0 && <option value="">No units</option>}
              {units.map((u) => (
                <option key={u.id} value={u.serial_number}>{u.serial_number} ({u.status})</option>
              ))}
            </select>
          </div>

          <div className="flex flex-col">
            <label className="text-[10px] font-bold text-slate-500 dark:text-slate-400 tracking-wider mb-0.5 uppercase">DATE</label>
            <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-[#1F3A5C] bg-slate-50 dark:bg-[#102237] text-slate-700 dark:text-slate-300 text-xs font-bold shadow-sm">
              <Clock size={13} className="text-blue-500" />
              <span>{new Date().toLocaleDateString()}</span>
            </div>
          </div>
        </div>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div className={`p-3 rounded-xl border text-xs font-bold flex items-center justify-between shadow-sm ${
          feedback.type === 'success'
            ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-700 dark:text-emerald-400'
            : 'bg-rose-500/10 border-rose-500/25 text-rose-700 dark:text-rose-400'
        }`}>
          <span className="flex items-center gap-2">
            {feedback.type === 'success' ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
            {feedback.message}
          </span>
          <button onClick={() => setFeedback(null)} className="opacity-60 hover:opacity-100"><X size={14} /></button>
        </div>
      )}

      {(loadingExec || loadingUnits) && (
        <div className="text-xs text-slate-500 flex items-center gap-2">
          <RefreshCw size={12} className="animate-spin" /> Loading recipe stations and serialized units...
        </div>
      )}
      {execError && (
        <div className="p-3 rounded-xl border border-rose-500/30 bg-rose-500/10 text-rose-600 text-xs font-bold flex items-center gap-2">
          <AlertTriangle size={14} /> {execError}
        </div>
      )}

      {!loadingExec && exec && steps.length === 0 && (
        <div className={`${card} p-6 text-center space-y-1`}>
          <Layers size={24} className="mx-auto text-slate-400" />
          <h2 className="text-sm font-bold text-slate-900 dark:text-white">No stations defined for this work order</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">Link an active recipe or routing to {exec.workOrder.woNumber} before running discrete assembly.</p>
        </div>
      )}

      {!loadingUnits && units.length === 0 && (
        <div className={`${card} p-6 text-center space-y-1`}>
          <QrCode size={24} className="mx-auto text-slate-400" />
          <h2 className="text-sm font-bold text-slate-900 dark:text-white">No serialized units found for this work order</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">Serialized units must exist in the database for {workOrder?.woNumber} before stations can be executed.</p>
        </div>
      )}

      {exec && steps.length > 0 && activeStep && activeUnit && (
        <>
          {/* 2. PROCESS SEQUENCE */}
          <div className={`${card} p-3.5 space-y-3`}>
            <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-2 border-b border-slate-200 dark:border-[#1F3A5C] gap-2">
              <h2 className="text-xs font-bold text-slate-900 dark:text-white tracking-wide uppercase flex items-center gap-2">
                <Layers size={15} className="text-blue-500" />
                <span>PROCESS SEQUENCE - {recipeLabel} ({steps.length} STATIONS)</span>
              </h2>
              <div className="flex items-center gap-3 text-[11px] font-bold text-slate-600 dark:text-slate-300">
                <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-emerald-500" /> Completed</span>
                <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-blue-500 animate-pulse" /> Active</span>
                <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-slate-400" /> Locked</span>
              </div>
            </div>

            <div className="space-y-1.5 bg-slate-50 dark:bg-[#102237] p-2.5 rounded-lg border border-slate-200 dark:border-[#1F3A5C]">
              <div className="flex justify-between items-center text-xs font-bold">
                <span className="text-slate-800 dark:text-slate-200">
                  Unit {activeUnit.serial_number}: <span className="text-blue-600 dark:text-blue-400">{completedStationCount} / {steps.length} stations</span>
                </span>
                <span className="text-blue-600 dark:text-blue-400 font-bold">{unitProgressPct}%</span>
              </div>
              <div className="w-full bg-slate-200 dark:bg-[#142A45] h-2 rounded-full overflow-hidden">
                <div className="bg-blue-600 dark:bg-blue-500 h-full rounded-full transition-all duration-500" style={{ width: `${unitProgressPct}%` }} />
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
              {steps.map((s, idx) => {
                const st = stationStatuses[s.stepNumber] || 'LOCKED';
                const isSelected = idx === activeStationIdx;
                return (
                  <button
                    key={s.stepNumber}
                    type="button"
                    disabled={st === 'LOCKED'}
                    onClick={() => setActiveStationIdx(idx)}
                    className={`p-2.5 rounded-lg border transition-all flex flex-col justify-between h-28 text-left ${
                      st === 'LOCKED'
                        ? 'opacity-55 cursor-not-allowed bg-slate-50 dark:bg-[#102237] border-slate-200 dark:border-[#1F3A5C]'
                        : isSelected
                        ? 'cursor-pointer bg-white dark:bg-[#174A7C] text-[#174A7C] dark:text-white shadow-md ring-1 ring-blue-500/40 border-blue-500 dark:border-transparent'
                        : st === 'COMPLETED'
                        ? 'cursor-pointer bg-emerald-500/10 border-emerald-500/30 hover:border-emerald-500/50'
                        : 'cursor-pointer bg-slate-50 dark:bg-[#102237] border-slate-200 dark:border-[#1F3A5C] hover:bg-white/70'
                    }`}
                  >
                    <div className="flex items-center justify-between w-full">
                      <span className="px-1.5 rounded text-[10px] font-bold bg-slate-200 dark:bg-[#142A45] text-slate-600 dark:text-slate-300">
                        Step {s.stepNumber}
                      </span>
                      {st === 'COMPLETED' ? <CheckCircle2 size={13} className="text-emerald-500" />
                        : st === 'IN_PROGRESS' ? <span className="w-2 h-2 rounded-full bg-blue-500 animate-pulse" />
                        : <Lock size={12} className="text-slate-400" />}
                    </div>
                    <span className="text-[11px] font-bold leading-tight line-clamp-2">{s.operationName}</span>
                    <div className="flex justify-between items-center text-[9px] font-mono border-t border-slate-200/50 dark:border-slate-700/50 pt-1">
                      <span className="font-semibold">{s.operationCode || s.machineCode || '-'}</span>
                      <span className={st === 'COMPLETED' ? 'text-emerald-600 dark:text-emerald-400' : st === 'IN_PROGRESS' ? 'text-blue-600 dark:text-blue-300' : 'text-slate-500'}>
                        {st === 'COMPLETED' ? 'Done' : st === 'IN_PROGRESS' ? 'Active' : 'Locked'}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 3. STATION CONTROLS RIBBON */}
          <div className={`${card} p-3.5 space-y-2`}>
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-blue-500/10 border border-blue-500/25 flex items-center justify-center text-blue-500 shrink-0">
                  <PenTool size={16} />
                </div>
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="text-xs font-bold text-slate-900 dark:text-white uppercase tracking-tight">
                      STATION {activeStep.stepNumber} EXECUTION CONTROLS
                    </h3>
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase border bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700">
                      {currentStationState}
                    </span>
                    {activeStep.workCenter && (
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/25">
                        {activeStep.workCenter}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    {activeStep.operationName}
                    {activeStep.machineCode && <> • Terminal: <strong className="text-slate-800 dark:text-slate-200">{activeStep.machineCode}</strong></>}
                    {activeStep.signoffRole && <> • Role: <strong className="text-slate-800 dark:text-slate-200">{activeStep.signoffRole}</strong></>}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-[#102237] border border-slate-200 dark:border-[#1F3A5C] text-xs font-bold text-slate-700 dark:text-slate-200">
                  <Clock size={13} className="text-blue-500" />
                  <span>Elapsed: {formatElapsed(elapsedSeconds)}</span>
                </div>
                <button type="button" onClick={() => setStepState((p) => (p === 'RUNNING' ? 'PAUSED' : 'RUNNING'))}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-[#142A45] hover:bg-[#102237] text-white border border-[#1F3A5C] rounded text-xs font-bold cursor-pointer">
                  {stepState === 'PAUSED' ? <Play size={13} /> : <Pause size={13} className="text-[#F5A623]" />}
                  <span>{stepState === 'PAUSED' ? 'Resume' : 'Pause'}</span>
                </button>
                <button type="button" onClick={() => setStepState('STOPPED')}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-[#142A45] hover:bg-[#102237] text-slate-200 border border-slate-700/80 rounded text-xs font-bold cursor-pointer">
                  <Square size={12} fill="currentColor" /><span>Stop</span>
                </button>
                {activeUnit.status !== 'REJECTED' && activeUnit.status !== 'FINISHED_INVENTORY' && activeUnit.status !== 'DISPATCHED' && (
                  <button type="button" onClick={() => setShowScrapModal(true)}
                    className="flex items-center gap-1.5 px-3 py-1.5 bg-rose-600 hover:bg-rose-500 text-white rounded text-xs font-bold cursor-pointer">
                    <AlertTriangle size={13} /><span>Scrap Unit</span>
                  </button>
                )}
              </div>
            </div>
            {activeStep.cpp && (
              <div className="text-xs text-slate-600 dark:text-slate-300 pt-1.5 border-t border-slate-200 dark:border-[#1F3A5C]">
                <strong className="text-slate-800 dark:text-slate-100">Recipe CPP:</strong> {activeStep.cpp}
              </div>
            )}
          </div>

          {/* 4. THREE-STEP INTERLOCK EXECUTION GRID */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
            {/* Column 1: BOM Barcode Verification */}
            <div className={`${card} p-3.5 space-y-3 flex flex-col justify-between`}>
              <div className="space-y-3">
                <div className="flex items-center justify-between pb-2 border-b border-slate-200 dark:border-[#1F3A5C]">
                  <h4 className="text-xs font-bold text-slate-900 dark:text-white uppercase flex items-center gap-1.5">
                    <Scan size={14} className="text-blue-500" />
                    <span>1. Scan BOM Components</span>
                  </h4>
                  <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${isAllComponentsVerified ? 'bg-emerald-500/15 text-emerald-600' : 'bg-amber-500/15 text-amber-700 dark:text-amber-400'}`}>
                    {verifiedCount}/{requiredComponents.length}
                  </span>
                </div>

                {requiredComponents.length === 0 ? (
                  <p className="text-xs text-slate-500 dark:text-slate-400">No component scans required for this station.</p>
                ) : (
                  <>
                    <div className="space-y-2">
                      {requiredComponents.map((c) => {
                        const ok = Boolean(verifiedParts[c.code.toUpperCase()]);
                        return (
                          <div key={c.code} className={`p-2 rounded-lg border flex items-center justify-between gap-2 ${
                            ok ? 'bg-emerald-500/5 border-emerald-500/30' : 'bg-slate-50 dark:bg-[#102237] border-slate-200 dark:border-[#1F3A5C]'
                          }`}>
                            <div className="min-w-0">
                              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">{c.name}</div>
                              <div className="text-[10px] font-mono text-slate-500 dark:text-slate-400">{c.code}</div>
                            </div>
                            {ok ? (
                              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 text-emerald-600 flex items-center gap-1 shrink-0">
                                <Check size={11} /> Verified
                              </span>
                            ) : (
                              <button type="button" disabled={currentStationState !== 'IN_PROGRESS'}
                                onClick={() => { setActiveScanTarget(c.code); setShowQrModal(true); }}
                                className="px-2 py-1 rounded text-[10px] font-bold bg-amber-600 hover:bg-amber-500 text-white flex items-center gap-1 shrink-0 disabled:opacity-40 cursor-pointer">
                                <Camera size={11} /> Scan
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    <form onSubmit={(e) => { e.preventDefault(); handleVerifyCode(barcodeInput); }} className="flex gap-1.5 pt-1">
                      <input
                        type="text"
                        value={barcodeInput}
                        onChange={(e) => setBarcodeInput(e.target.value)}
                        disabled={currentStationState !== 'IN_PROGRESS'}
                        placeholder="Scan or type component barcode..."
                        className="flex-1 bg-slate-50 dark:bg-[#102237] border border-slate-300 dark:border-[#1F3A5C] text-slate-900 dark:text-white text-xs rounded-lg px-2.5 py-1.5 font-mono"
                      />
                      <button type="submit" disabled={currentStationState !== 'IN_PROGRESS' || !barcodeInput.trim()}
                        className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold disabled:opacity-40 cursor-pointer">
                        Verify
                      </button>
                    </form>
                  </>
                )}
              </div>
            </div>

            {/* Column 2: Work Instruction & Inspection */}
            <div className={`${card} p-3.5 space-y-3 flex flex-col justify-between`}>
              <div className="space-y-3">
                <div className="flex items-center justify-between pb-2 border-b border-slate-200 dark:border-[#1F3A5C]">
                  <h4 className="text-xs font-bold text-slate-900 dark:text-white uppercase flex items-center gap-1.5">
                    <FileCheck size={14} className="text-blue-500" />
                    <span>2. Physical Inspection</span>
                  </h4>
                  <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${inspected ? 'bg-emerald-500/15 text-emerald-600' : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400'}`}>
                    {inspected ? 'Confirmed' : 'Pending'}
                  </span>
                </div>

                <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-[#102237] border border-slate-200 dark:border-[#1F3A5C] text-xs text-slate-700 dark:text-slate-200 leading-relaxed">
                  {activeStep.instruction || 'Follow the work order routing and verify physical workmanship.'}
                </div>

                <label className={`flex items-start gap-2.5 p-2.5 rounded-lg border cursor-pointer ${
                  inspected ? 'bg-emerald-500/10 border-emerald-500/30' : 'bg-slate-50 dark:bg-[#102237] border-slate-200 dark:border-[#1F3A5C]'
                }`}>
                  <input
                    type="checkbox"
                    checked={inspected}
                    disabled={currentStationState !== 'IN_PROGRESS'}
                    onChange={(e) => setInspected(e.target.checked)}
                    className="mt-0.5 accent-emerald-600 w-4 h-4 cursor-pointer"
                  />
                  <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    I have completed the station operation and physically verified all inspection requirements for {activeUnit.serial_number}.
                  </span>
                </label>
              </div>

              <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1.5 pt-2 border-t border-slate-200 dark:border-[#1F3A5C]">
                <CheckSquare size={13} className="text-blue-500" />
                <span>Inspection must be manually confirmed before sign-off.</span>
              </div>
            </div>

            {/* Column 3: Dual Electronic Signature */}
            <div className={`${card} p-3.5 space-y-3 flex flex-col justify-between`}>
              <div className="space-y-2.5">
                <div className="flex items-center justify-between pb-2 border-b border-slate-200 dark:border-[#1F3A5C]">
                  <h4 className="text-xs font-bold text-slate-900 dark:text-white uppercase flex items-center gap-1.5">
                    <ShieldCheck size={14} className="text-purple-500" />
                    <span>3. Dual E-Signature</span>
                  </h4>
                  <span className="text-[10px] font-bold text-purple-600 dark:text-purple-400 flex items-center gap-1">
                    <Database size={11} /> 21 CFR Part 11
                  </span>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-bold text-slate-700 dark:text-slate-300 block">
                    1. Performer ({currentUser?.username || 'signed-in operator'})
                  </label>
                  <input
                    type="text"
                    value={operatorSig}
                    onChange={(e) => setOperatorSig(e.target.value)}
                    disabled={currentStationState !== 'IN_PROGRESS'}
                    placeholder="Performer full name / signature"
                    className="w-full bg-slate-50 dark:bg-[#102237] border border-slate-300 dark:border-[#1F3A5C] text-slate-900 dark:text-white text-xs rounded-lg px-2.5 py-1.5 font-medium"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-[11px] font-bold text-slate-700 dark:text-slate-300 block">
                    2. Independent Verifier ({activeStep.signoffRole || 'Supervisor / QA'})
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={verifierUsername}
                      onChange={(e) => setVerifierUsername(e.target.value)}
                      disabled={currentStationState !== 'IN_PROGRESS'}
                      placeholder="Verifier username"
                      autoComplete="off"
                      className="w-full bg-slate-50 dark:bg-[#102237] border border-slate-300 dark:border-[#1F3A5C] text-slate-900 dark:text-white text-xs rounded-lg px-2.5 py-1.5 font-medium"
                    />
                    <input
                      type="password"
                      value={verifierPassword}
                      onChange={(e) => setVerifierPassword(e.target.value)}
                      disabled={currentStationState !== 'IN_PROGRESS'}
                      placeholder="Verifier password"
                      autoComplete="new-password"
                      className="w-full bg-slate-50 dark:bg-[#102237] border border-slate-300 dark:border-[#1F3A5C] text-slate-900 dark:text-white text-xs rounded-lg px-2.5 py-1.5 font-medium"
                    />
                  </div>
                  <input
                    type="text"
                    value={verifierSig}
                    onChange={(e) => setVerifierSig(e.target.value)}
                    disabled={currentStationState !== 'IN_PROGRESS'}
                    placeholder="Verifier signature note (optional)"
                    className="w-full bg-slate-50 dark:bg-[#102237] border border-slate-300 dark:border-[#1F3A5C] text-slate-900 dark:text-white text-xs rounded-lg px-2.5 py-1.5 font-medium"
                  />
                  <p className="text-[10px] text-slate-500 dark:text-slate-400">
                    Verifier must be a different person (Supervisor, Quality Engineer, Production Manager or Admin of this plant).
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={handleCompleteStation}
                disabled={isSavingDb || currentStationState !== 'IN_PROGRESS'}
                className={`w-full py-2.5 px-4 rounded-lg text-xs font-extrabold uppercase tracking-wide transition shadow-md flex items-center justify-center gap-2 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                  canSignOff ? 'bg-blue-600 hover:bg-blue-500 text-white' : 'bg-slate-700 hover:bg-slate-600 text-white'
                }`}
              >
                {isSavingDb ? <RefreshCw size={13} className="animate-spin" /> : <PenTool size={13} />}
                <span>
                  {currentStationState === 'COMPLETED'
                    ? 'Station Completed'
                    : isSavingDb
                    ? 'Verifying & Saving...'
                    : `Sign & Complete Station ${activeStep.stepNumber}`}
                </span>
              </button>
            </div>
          </div>
        </>
      )}

      {/* 5. WORK ORDER COUNTERS & BATCH CLOSURE */}
      <div className={`${card} p-3 flex flex-col lg:flex-row justify-between items-center gap-3`}>
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-blue-500/10 border border-blue-500/25 flex items-center justify-center text-blue-500 shrink-0">
            <Activity size={18} />
          </div>
          <div>
            <h4 className="text-xs font-bold text-slate-900 dark:text-white uppercase tracking-wider">WORK ORDER OUTPUT</h4>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              {exec?.workOrder.woNumber || workOrder?.woNumber} • Yield:{' '}
              <strong className="text-emerald-500">{batchYield === null ? 'n/a' : `${batchYield}%`}</strong> • Remaining:{' '}
              <strong>{remainingQty.toLocaleString()} {exec?.workOrder.uom || 'PCS'}</strong>
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3 flex-wrap justify-center">
          <div className="bg-emerald-500/10 border border-emerald-500/30 rounded-xl px-5 py-2 text-center min-w-[100px]">
            <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300 uppercase block">GOOD</span>
            <span className="text-2xl font-bold text-emerald-600 dark:text-emerald-400 block">{goodQty.toLocaleString()}</span>
          </div>
          <div className="bg-rose-500/10 border border-rose-500/30 rounded-xl px-5 py-2 text-center min-w-[95px]">
            <span className="text-[10px] font-bold text-rose-700 dark:text-rose-300 uppercase block">SCRAP</span>
            <span className="text-2xl font-bold text-rose-600 dark:text-rose-400 block">{scrapQty.toLocaleString()}</span>
          </div>
          {!isBatchClosed ? (
            <button type="button" onClick={() => { setBatchCloseError(null); setCloseSupervisorPassword(''); setShowCloseBatchModal(true); }}
              className="px-4 py-2 rounded-lg text-xs font-bold bg-indigo-600 hover:bg-indigo-500 text-white cursor-pointer">
              Close Batch ({goodQty}/{targetQty})
            </button>
          ) : (
            <span className="px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-500/15 text-emerald-600 border border-emerald-500/30">
              Batch Closed
            </span>
          )}
        </div>
      </div>

      {/* SCRAP MODAL */}
      {showScrapModal && activeUnit && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="bg-white dark:bg-[#142A45] border-2 border-rose-500/30 rounded-xl max-w-md w-full shadow-2xl overflow-hidden">
            <div className="p-3.5 border-b border-slate-200 dark:border-[#1F3A5C] flex items-center justify-between bg-slate-50 dark:bg-[#102237]">
              <span className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <AlertTriangle size={15} className="text-rose-500" /> Scrap Unit {activeUnit.serial_number}
              </span>
              <button onClick={() => setShowScrapModal(false)} className="text-slate-400 hover:text-white"><X size={15} /></button>
            </div>
            <form onSubmit={handleScrapSubmit} className="p-4 space-y-3">
              <div>
                <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1">Defect Reason</label>
                <select value={scrapReason} onChange={(e) => setScrapReason(e.target.value)} className={`${selectCls} w-full`}>
                  <option value="DEFECT_MECHANISM">Mechanical / Assembly Defect</option>
                  <option value="COSMETIC_DAMAGE">Cosmetic / Trim Damage</option>
                  <option value="DIMENSIONAL_OOS">Out of Dimensional Spec</option>
                  <option value="ELECTRICAL_FAIL">Electrical / Functional Test Fail</option>
                </select>
              </div>
              <div>
                <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1">Notes</label>
                <textarea rows={3} required value={scrapNotes} onChange={(e) => setScrapNotes(e.target.value)}
                  placeholder="Describe the defect..."
                  className="w-full bg-slate-50 dark:bg-[#102237] border border-slate-300 dark:border-[#1F3A5C] text-slate-900 dark:text-white text-xs rounded-lg px-3 py-2" />
              </div>
              <div className="flex justify-end gap-2 pt-2 border-t border-slate-200 dark:border-[#1F3A5C]">
                <button type="button" onClick={() => setShowScrapModal(false)} className="px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-500">Cancel</button>
                <button type="submit" disabled={isSubmittingScrap} className="px-4 py-1.5 rounded-lg text-xs font-bold bg-rose-600 hover:bg-rose-500 text-white disabled:opacity-50">
                  {isSubmittingScrap ? 'Saving...' : 'Confirm Scrap'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* BATCH CLOSURE MODAL */}
      {showCloseBatchModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="bg-white dark:bg-[#142A45] border-2 border-[#174A7C]/35 rounded-xl max-w-md w-full shadow-2xl overflow-hidden">
            <div className="p-3.5 border-b border-slate-200 dark:border-[#1F3A5C] flex items-center justify-between bg-slate-50 dark:bg-[#102237]">
              <span className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <Lock size={15} className="text-blue-500" /> Close &amp; Certify Work Order
              </span>
              <button onClick={() => setShowCloseBatchModal(false)} className="text-slate-400 hover:text-white"><X size={15} /></button>
            </div>
            <form onSubmit={handleCloseBatchSubmit} className="p-4 space-y-3">
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Re-authenticate with an independent Supervisor, Quality Engineer, Production Manager or Admin account for this plant to close{' '}
                <strong>{exec?.workOrder.woNumber || workOrder?.woNumber}</strong> ({goodQty} good, {scrapQty} scrap).
              </p>
              {batchCloseError && (
                <div className="p-2 rounded-lg bg-rose-500/10 border border-rose-500/25 text-rose-600 dark:text-rose-400 text-xs font-bold">
                  {batchCloseError}
                </div>
              )}
              <div>
                <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1">Supervisor Username</label>
                <input type="text" required autoComplete="off" value={closeSupervisorUsername} onChange={(e) => setCloseSupervisorUsername(e.target.value)}
                  className="w-full bg-slate-50 dark:bg-[#102237] border border-slate-300 dark:border-[#1F3A5C] text-slate-900 dark:text-white text-xs rounded-lg px-3 py-2" />
              </div>
              <div>
                <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1">Re-authentication Password (21 CFR §11.200)</label>
                <input type="password" required autoComplete="new-password" value={closeSupervisorPassword} onChange={(e) => setCloseSupervisorPassword(e.target.value)}
                  className="w-full bg-slate-50 dark:bg-[#102237] border border-slate-300 dark:border-[#1F3A5C] text-slate-900 dark:text-white text-xs rounded-lg px-3 py-2 font-mono" />
              </div>
              <div>
                <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1">Supervisor Signature / Meaning</label>
                <input type="text" required value={closeSupervisorSig} onChange={(e) => setCloseSupervisorSig(e.target.value)}
                  placeholder="Full name and release statement"
                  className="w-full bg-slate-50 dark:bg-[#102237] border border-slate-300 dark:border-[#1F3A5C] text-slate-900 dark:text-white text-xs rounded-lg px-3 py-2" />
              </div>
              <div className="flex justify-end gap-2 pt-2 border-t border-slate-200 dark:border-[#1F3A5C]">
                <button type="button" onClick={() => setShowCloseBatchModal(false)} className="px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-500">Cancel</button>
                <button type="submit" disabled={isClosingBatch} className="px-4 py-1.5 rounded-lg text-xs font-bold bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-50">
                  {isClosingBatch ? 'Certifying...' : 'Authenticate & Close Batch'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* QR SCANNER MODAL (no demo 1-click pills) */}
      {showQrModal && (
        <QrScannerModal
          title="Component Barcode Verification (Poka-Yoke)"
          subtitle={activeScanTarget ? `Scan barcode for ${activeScanTarget}` : 'Scan required component barcode'}
          expectedSku={activeScanTarget || undefined}
          sampleCodes={[]}
          onScan={(code) => {
            if (handleVerifyCode(code)) {
              setShowQrModal(false);
              setActiveScanTarget(null);
            }
          }}
          onClose={() => { setShowQrModal(false); setActiveScanTarget(null); }}
        />
      )}
    </div>
  );
}
