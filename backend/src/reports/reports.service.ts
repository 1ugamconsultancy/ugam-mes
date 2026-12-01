import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { randomUUID } from 'crypto';
import { currentAccess, currentPlant } from '../auth/access-context';
import { ShiftsService } from './shifts.service';
import {
  Iv, Shift, addDays, dayBoundsUtc, eachDate, intersectIv, mergeIv, shiftDurationMin, shiftOf, shiftWindows, subtractIv, totalIv,
} from './shift.util';

export const REPORT_TYPES = [
  'production-summary', 'work-order-execution', 'oee', 'downtime',
  'quality-inspection', 'material-vs-bom', 'product-genealogy', 'recipe-execution',
] as const;
export type ReportType = typeof REPORT_TYPES[number];

export const REPORT_TITLES: Record<ReportType, string> = {
  'production-summary': 'Daily / Shift Production Summary',
  'work-order-execution': 'Work Order Execution Report',
  'oee': 'OEE Report',
  'downtime': 'Downtime Analysis',
  'quality-inspection': 'Quality Inspection Report',
  'material-vs-bom': 'Material Consumption vs BOM',
  'product-genealogy': 'Product Genealogy Report',
  'recipe-execution': 'Recipe Execution & Sign-off',
};

export interface ReportColumn { key: string; label: string; align?: 'left' | 'right' | 'center' }
export interface ReportSection { title: string; columns: ReportColumn[]; rows: Record<string, any>[]; note?: string }
export interface ReportResult {
  meta: {
    reportId: string; type: ReportType; title: string; plantName: string; organizationName: string;
    period: { from: string; to: string; timezone: string } | null; timezone: string; filters: string[]; generatedAt: string; generatedBy: string;
  };
  kpis: { label: string; value: string }[];
  sections: ReportSection[];
  chart?: { title: string; xKey: string; series: { key: string; label: string }[]; data: Record<string, any>[]; unit?: string };
  notes: string[];
}

interface Ctx {
  type: ReportType; plantId: string; plantName: string; orgName: string; tz: string; shifts: Shift[];
  from?: string; to?: string; start?: Date; end?: Date;
  workOrderId?: string; equipmentId?: string; shiftName?: string; includeUnverified: boolean;
  actorName: string; generatedAt: Date; filters: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ROWS = 2000;
const MAX_DAYS = 366;

const PERIOD_TYPES: ReportType[] = ['production-summary', 'oee', 'downtime', 'quality-inspection', 'material-vs-bom'];
const WO_REQUIRED: ReportType[] = ['work-order-execution', 'product-genealogy', 'recipe-execution'];

@Injectable()
export class ReportsService {
  constructor(private db: DataSource, private shiftsService: ShiftsService) {}

  // ------------------------------------------------------------------ formatting
  private num(v: any, dp = 2): string {
    if (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) return 'n/a';
    return Number(v).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: dp });
  }
  private pct(v: number | null | undefined, dp = 1): string {
    return v === null || v === undefined || !Number.isFinite(v) ? 'n/a' : `${v.toFixed(dp)}%`;
  }
  private hrs(ms: number): string { return (ms / 3600000).toFixed(2); }
  private dt(d: any, tz: string): string {
    if (!d) return '';
    const date = d instanceof Date ? d : new Date(d);
    if (isNaN(date.getTime())) return '';
    return new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
      .format(date).replace(',', '');
  }
  private dstr(ymd: string): string {
    const [y, m, d] = ymd.split('-').map(Number);
    return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(Date.UTC(y, m - 1, d)));
  }
  private cap<T>(rows: T[], section: { note?: string }): T[] {
    if (rows.length <= MAX_ROWS) return rows;
    section.note = `Showing the first ${MAX_ROWS} of ${rows.length} rows. Narrow the period or selection to see the rest.`;
    return rows.slice(0, MAX_ROWS);
  }
  private async userNames(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
    const list = [...new Set(ids.filter((x): x is string => !!x && UUID.test(x)))];
    const map = new Map<string, string>();
    if (!list.length) return map;
    const rows = await this.db.query(
      "SELECT id, COALESCE(NULLIF(trim(coalesce(first_name,'')||' '||coalesce(last_name,'')),''), username) AS name FROM users WHERE id = ANY($1::uuid[])", [list]);
    rows.forEach((r: any) => map.set(r.id, r.name));
    return map;
  }

  // ------------------------------------------------------------------ context & options
  async options() {
    const plantId = currentPlant();
    const workOrders = await this.db.query(
      `SELECT wo.id, wo.wo_number, wo.status, wo.planned_start, wo.planned_end, p.sku, p.name AS product_name
         FROM work_orders wo LEFT JOIN products p ON p.id = wo.product_id
        WHERE wo.plant_id = $1 ORDER BY wo.created_at DESC LIMIT 500`, [plantId]);
    const equipment = await this.db.query(
      `SELECT m.id, m.code, m.name
         FROM machines m JOIN lines l ON l.id = m.line_id JOIN areas a ON a.id = l.area_id
        WHERE a.plant_id = $1 ORDER BY m.code`, [plantId]);
    const { shifts } = await this.shiftsService.forPlant(plantId);
    return {
      workOrders: workOrders.map((w: any) => ({ id: w.id, woNumber: w.wo_number, status: w.status, productSku: w.sku, productName: w.product_name })),
      equipment: equipment.map((e: any) => ({ id: e.id, code: e.code, name: e.name })),
      shifts: shifts.filter((s) => s.isActive).map((s) => ({ name: s.name, startTime: s.startTime, endTime: s.endTime })),
    };
  }

  private async context(type: ReportType, q: any): Promise<Ctx> {
    const plantId = currentPlant();
    const actor = currentAccess();
    const [plant] = await this.db.query(
      'SELECT p.name, p.timezone, o.name AS org_name FROM plants p LEFT JOIN organizations o ON o.id = p.organization_id WHERE p.id = $1', [plantId]);
    if (!plant) throw new NotFoundException('Plant not found');
    const tz = plant.timezone || 'UTC';
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { throw new BadRequestException('Plant time zone is invalid'); }
    const { shifts } = await this.shiftsService.forPlant(plantId);
    const names = await this.userNames([actor.sub]);

    const c: Ctx = {
      type, plantId, plantName: plant.name, orgName: plant.org_name || '', tz, shifts,
      includeUnverified: String(q.includeUnverified) === 'true',
      actorName: names.get(actor.sub) || actor.username, generatedAt: new Date(), filters: [],
    };

    if (q.workOrderId) {
      if (!UUID.test(String(q.workOrderId))) throw new BadRequestException('Invalid work order');
      const [wo] = await this.db.query('SELECT id, wo_number FROM work_orders WHERE id=$1 AND plant_id=$2', [q.workOrderId, plantId]);
      if (!wo) throw new NotFoundException('Work order not found');
      c.workOrderId = wo.id;
      c.filters.push(`Work order: ${wo.wo_number}`);
    }
    if (WO_REQUIRED.includes(type) && !c.workOrderId) throw new BadRequestException('Select a work order / batch for this report');

    if (q.equipmentId) {
      if (!UUID.test(String(q.equipmentId))) throw new BadRequestException('Invalid equipment');
      const [m] = await this.db.query(
        `SELECT m.id, m.code FROM machines m JOIN lines l ON l.id=m.line_id JOIN areas a ON a.id=l.area_id WHERE m.id=$1 AND a.plant_id=$2`, [q.equipmentId, plantId]);
      if (!m) throw new NotFoundException('Equipment not found in this plant');
      c.equipmentId = m.id;
      c.filters.push(`Equipment: ${m.code}`);
    }
    if (q.shift) {
      const sh = shifts.find((s) => s.name === String(q.shift));
      if (!sh) throw new BadRequestException('Unknown shift');
      c.shiftName = sh.name;
      c.filters.push(`Shift: ${sh.name}`);
    }

    if (PERIOD_TYPES.includes(type)) {
      const hasPeriod = q.from || q.to;
      const woOnlyOk = !!c.workOrderId && ['quality-inspection', 'material-vs-bom'].includes(type);
      if (hasPeriod || !woOnlyOk) {
        if (!DATE.test(String(q.from)) || !DATE.test(String(q.to))) throw new BadRequestException('Select a period (from and to dates)');
        if (q.to < q.from) throw new BadRequestException('The end date is before the start date');
        const days = eachDate(q.from, q.to).length;
        if (days > MAX_DAYS) throw new BadRequestException(`The period is limited to ${MAX_DAYS} days`);
        const { startMs, endMs } = dayBoundsUtc(q.from, q.to, tz);
        if (isNaN(startMs) || isNaN(endMs)) throw new BadRequestException('Invalid dates');
        c.from = q.from; c.to = q.to; c.start = new Date(startMs); c.end = new Date(endMs);
      }
    }
    if (c.includeUnverified && ['production-summary', 'oee', 'quality-inspection'].includes(type)) c.filters.push('Includes unverified entries');
    return c;
  }

  // ------------------------------------------------------------------ public API
  async generate(type: string, q: any): Promise<ReportResult> {
    if (!(REPORT_TYPES as readonly string[]).includes(type)) throw new NotFoundException('Unknown report');
    const t = type as ReportType;
    const c = await this.context(t, q);
    const body: Omit<ReportResult, 'meta'> = await ({
      'production-summary': () => this.productionSummary(c),
      'work-order-execution': () => this.workOrderExecution(c),
      'oee': () => this.oee(c),
      'downtime': () => this.downtime(c),
      'quality-inspection': () => this.qualityInspection(c),
      'material-vs-bom': () => this.materialVsBom(c),
      'product-genealogy': () => this.productGenealogy(c),
      'recipe-execution': () => this.recipeExecution(c),
    } as Record<ReportType, () => Promise<Omit<ReportResult, 'meta'>>>)[t]();
    const stamp = c.generatedAt.toISOString().replace(/[-:T]/g, '').slice(0, 14);
    return {
      meta: {
        reportId: `RPT-${t.split('-').map((w) => w[0]).join('').toUpperCase()}-${stamp}-${randomUUID().slice(0, 4).toUpperCase()}`,
        type: t, title: REPORT_TITLES[t], plantName: c.plantName, organizationName: c.orgName,
        period: c.from ? { from: c.from, to: c.to!, timezone: c.tz } : null, timezone: c.tz,
        filters: c.filters, generatedAt: c.generatedAt.toISOString(), generatedBy: c.actorName,
      },
      ...body,
    };
  }

  async audit(action: string, reportId: string, type: string, q: any) {
    try {
      const actor = currentAccess();
      await this.db.query(
        'INSERT INTO audit_trail(id, user_id, username, action, new_value, reason, timestamp, plant_id) VALUES($1,$2,$3,$4,$5,$6,now(),$7)',
        [randomUUID(), actor.sub, actor.username, action, JSON.stringify({ type, params: q }), `Report ${reportId}`, actor.plantId || null]);
    } catch { /* auditing must never block a report */ }
  }

  // ------------------------------------------------------------------ 1. production summary
  private async productionSummary(c: Ctx) {
    const params: any[] = [c.plantId, c.start, c.end];
    let where = 'pl.plant_id=$1 AND pl.timestamp >= $2 AND pl.timestamp < $3';
    if (!c.includeUnverified) where += ' AND pl.evidence_verified = true';
    if (c.workOrderId) { params.push(c.workOrderId); where += ` AND pl.work_order_id=$${params.length}`; }
    const rows = await this.db.query(
      `SELECT pl.timestamp, pl.count_good, pl.count_scrap, pl.evidence_verified, wo.wo_number, p.sku, p.name AS product_name, m.code AS machine_code
         FROM production_logs pl JOIN work_orders wo ON wo.id = pl.work_order_id
         LEFT JOIN products p ON p.id = wo.product_id LEFT JOIN machines m ON m.id = pl.machine_id
        WHERE ${where} ORDER BY pl.timestamp`, params);
    const notes: string[] = [];
    if (!c.includeUnverified) {
      const w2 = where.replace(' AND pl.evidence_verified = true', '');
      const [x] = await this.db.query(`SELECT count(*)::int AS n FROM production_logs pl WHERE ${w2} AND pl.evidence_verified = false`, params);
      if (x.n > 0) notes.push(`${x.n} production entr${x.n === 1 ? 'y' : 'ies'} in this period ${x.n === 1 ? 'is' : 'are'} not evidence-verified and ${x.n === 1 ? 'was' : 'were'} excluded. Tick "Include unverified entries" to include them.`);
    }
    const order = new Map(c.shifts.map((s, i) => [s.name, i]));
    const agg = new Map<string, any>();
    for (const r of rows) {
      const sh = shiftOf(new Date(r.timestamp), c.tz, c.shifts);
      if (c.shiftName && sh.name !== c.shiftName) continue;
      const key = [sh.shiftDate, sh.name, r.wo_number, r.machine_code || ''].join('|');
      const a = agg.get(key) || { shiftDate: sh.shiftDate, shift: sh.name, wo: r.wo_number, product: `${r.sku || ''} ${r.product_name || ''}`.trim(), machine: r.machine_code || '-', good: 0, scrap: 0, entries: 0 };
      a.good += Number(r.count_good); a.scrap += Number(r.count_scrap); a.entries += 1;
      agg.set(key, a);
    }
    const list = [...agg.values()].sort((a, b) => a.shiftDate.localeCompare(b.shiftDate) || (order.get(a.shift) ?? 99) - (order.get(b.shift) ?? 99) || a.wo.localeCompare(b.wo));
    const good = list.reduce((n, a) => n + a.good, 0), scrap = list.reduce((n, a) => n + a.scrap, 0), total = good + scrap;
    const detail: ReportSection = {
      title: 'Production by day, shift, work order and machine',
      columns: [
        { key: 'date', label: 'Date' }, { key: 'shift', label: 'Shift' }, { key: 'wo', label: 'Work order' }, { key: 'product', label: 'Product' },
        { key: 'machine', label: 'Machine' }, { key: 'good', label: 'Good', align: 'right' }, { key: 'scrap', label: 'Scrap', align: 'right' },
        { key: 'total', label: 'Total', align: 'right' }, { key: 'yield', label: 'Yield %', align: 'right' },
      ],
      rows: [],
    };
    detail.rows = this.cap(list.map((a) => ({
      date: this.dstr(a.shiftDate), shift: a.shift, wo: a.wo, product: a.product, machine: a.machine, good: this.num(a.good, 0), scrap: this.num(a.scrap, 0),
      total: this.num(a.good + a.scrap, 0), yield: a.good + a.scrap ? this.pct(100 * a.good / (a.good + a.scrap)) : 'n/a',
    })), detail);
    const byShift = new Map<string, { good: number; scrap: number }>();
    list.forEach((a) => { const x = byShift.get(a.shift) || { good: 0, scrap: 0 }; x.good += a.good; x.scrap += a.scrap; byShift.set(a.shift, x); });
    const shiftSection: ReportSection = {
      title: 'Totals by shift',
      columns: [{ key: 'shift', label: 'Shift' }, { key: 'good', label: 'Good', align: 'right' }, { key: 'scrap', label: 'Scrap', align: 'right' }, { key: 'yield', label: 'Yield %', align: 'right' }],
      rows: [...byShift.entries()].sort((a, b) => (order.get(a[0]) ?? 99) - (order.get(b[0]) ?? 99)).map(([name, v]) => ({
        shift: name, good: this.num(v.good, 0), scrap: this.num(v.scrap, 0), yield: v.good + v.scrap ? this.pct(100 * v.good / (v.good + v.scrap)) : 'n/a' })),
    };
    const byDay = new Map<string, { good: number; scrap: number }>();
    list.forEach((a) => { const x = byDay.get(a.shiftDate) || { good: 0, scrap: 0 }; x.good += a.good; x.scrap += a.scrap; byDay.set(a.shiftDate, x); });
    if (!list.length) notes.push('No production was recorded for the selected period and filters.');
    return {
      kpis: [
        { label: 'Good units', value: this.num(good, 0) }, { label: 'Scrap units', value: this.num(scrap, 0) }, { label: 'Total units', value: this.num(total, 0) },
        { label: 'Yield', value: total ? this.pct(100 * good / total) : 'n/a' }, { label: 'Work orders', value: String(new Set(list.map((a) => a.wo)).size) },
      ],
      sections: [detail, shiftSection],
      chart: { title: 'Good and scrap units by day', xKey: 'date', series: [{ key: 'good', label: 'Good' }, { key: 'scrap', label: 'Scrap' }],
        data: [...byDay.entries()].sort().map(([d, v]) => ({ date: this.dstr(d).slice(0, 6), good: v.good, scrap: v.scrap })) },
      notes,
    };
  }

  // ------------------------------------------------------------------ 3. OEE
  private async oee(c: Ctx) {
    const notes: string[] = [];
    const active = c.shifts.filter((s) => s.isActive);
    const nowMs = Date.now();
    const periodEnd = Math.min(c.end!.getTime(), nowMs);
    const windows = shiftWindows(addDays(c.from!, -1), c.to!, c.tz, c.shifts).map((w) => [Math.max(w[0], c.start!.getTime()), Math.min(w[1], periodEnd)] as Iv).filter((w) => w[1] > w[0]);
    const W = mergeIv(windows);
    const avgShiftHours = active.length ? active.reduce((n, s) => n + shiftDurationMin(s), 0) / active.length / 60 : 0;

    const params: any[] = [c.plantId];
    let mw = 'a.plant_id = $1';
    if (c.equipmentId) { params.push(c.equipmentId); mw += ` AND m.id = $${params.length}`; }
    const machines = await this.db.query(
      `SELECT m.id, m.code, m.name, e.capacity_per_shift, e.oee_applicable
         FROM machines m JOIN lines l ON l.id = m.line_id JOIN areas a ON a.id = l.area_id
         LEFT JOIN equipment_master e ON e.equipment_id = m.code AND e.plant_id = a.plant_id
        WHERE ${mw} ORDER BY m.code`, params);
    const list = machines.filter((m: any) => m.oee_applicable !== 'N');
    const ids = list.map((m: any) => m.id);

    const counts = ids.length ? await this.db.query(
      `SELECT machine_id, sum(count_good)::bigint AS good, sum(count_scrap)::bigint AS scrap
         FROM production_logs WHERE plant_id=$1 AND machine_id = ANY($2::uuid[]) AND timestamp >= $3 AND timestamp < $4 ${c.includeUnverified ? '' : 'AND evidence_verified = true'}
        GROUP BY machine_id`, [c.plantId, ids, c.start, c.end]) : [];
    const countBy = new Map<string, any>(counts.map((r: any) => [r.machine_id, r]));
    const events = ids.length ? await this.db.query(
      `SELECT machine_id, started_at, ended_at, is_planned FROM downtime_events
        WHERE machine_id = ANY($1::uuid[]) AND started_at < $3 AND COALESCE(ended_at, now()) > $2`, [ids, c.start, c.end]) : [];

    if (!active.length) notes.push('No active shifts are configured for this plant, so planned production time cannot be determined. Define shifts in Administration → Shift Settings.');
    if (!c.includeUnverified) {
      const [x] = await this.db.query(`SELECT count(*)::int AS n FROM production_logs WHERE plant_id=$1 AND timestamp >= $2 AND timestamp < $3 AND evidence_verified = false`, [c.plantId, c.start, c.end]);
      if (x.n > 0) notes.push(`${x.n} production entr${x.n === 1 ? 'y is' : 'ies are'} not evidence-verified and were excluded from counts. Tick "Include unverified entries" to include them.`);
    }
    if (c.end!.getTime() > nowMs) notes.push('The selected period extends into the future. Planned production time is counted only up to the current time.');
    notes.push('Planned production time = the plant\'s active shift windows in the period, less planned downtime. Availability = (planned production time − unplanned downtime) ÷ planned production time. Performance = total units ÷ (run time × ideal rate), where ideal rate = equipment capacity per shift ÷ average shift length. Quality = good ÷ total units. OEE is shown only when all three are calculable.');

    const rows: Record<string, any>[] = [];
    const chartData: Record<string, any>[] = [];
    for (const m of list) {
      const cnt = countBy.get(m.id);
      const good = cnt ? Number(cnt.good) : 0, scrap = cnt ? Number(cnt.scrap) : 0, total = good + scrap;
      const mine = events.filter((e: any) => e.machine_id === m.id);
      const toIv = (e: any): Iv => [Math.max(new Date(e.started_at).getTime(), c.start!.getTime()), Math.min(e.ended_at ? new Date(e.ended_at).getTime() : nowMs, periodEnd)];
      const planned = intersectIv(mergeIv(mine.filter((e: any) => e.is_planned).map(toIv)), W);
      const unplanned = subtractIv(intersectIv(mergeIv(mine.filter((e: any) => !e.is_planned).map(toIv)), W), planned);
      const plannedMs = totalIv(W), plannedDtMs = totalIv(planned), unplannedMs = totalIv(unplanned);
      const ppt = plannedMs - plannedDtMs, run = ppt - unplannedMs;
      const why: string[] = [];
      let A: number | null = null, P: number | null = null, Q: number | null = null, O: number | null = null;
      if (ppt > 0) A = 100 * run / ppt; else why.push('no planned production time');
      if (total > 0) Q = 100 * good / total; else why.push('no production counts recorded');
      const cap = Number(m.capacity_per_shift);
      if (!(cap > 0) || !(avgShiftHours > 0)) why.push('no ideal rate (equipment capacity per shift not set)');
      else if (total > 0 && run > 0) P = 100 * total / ((run / 3600000) * (cap / avgShiftHours));
      if (A !== null && P !== null && Q !== null) O = A * P * Q / 10000;
      if (P !== null && P > 100) why.push('performance above 100% - check capacity setting or counts');
      rows.push({
        equipment: `${m.code} ${m.name && m.name !== m.code ? '- ' + m.name : ''}`.trim(), planned: this.hrs(plannedMs), plannedDt: this.hrs(plannedDtMs), unplannedDt: this.hrs(unplannedMs),
        run: this.hrs(Math.max(run, 0)), availability: this.pct(A), performance: this.pct(P), quality: this.pct(Q), oee: this.pct(O),
        good: this.num(good, 0), scrap: this.num(scrap, 0), remarks: O === null || why.length ? `n/a reason: ${why.join('; ') || '-'}` : '',
      });
      if (A !== null || P !== null || Q !== null) chartData.push({ equipment: m.code, Availability: A === null ? null : +A.toFixed(1), Performance: P === null ? null : +P.toFixed(1), Quality: Q === null ? null : +Q.toFixed(1), OEE: O === null ? null : +O.toFixed(1) });
    }
    if (!list.length) notes.push('No equipment is available for this selection.');
    const withOee = rows.filter((r) => r.oee !== 'n/a').length;
    return {
      kpis: [
        { label: 'Equipment', value: String(list.length) }, { label: 'With full OEE', value: String(withOee) },
        { label: 'Planned time (h)', value: this.hrs(totalIv(W)) }, { label: 'Active shifts', value: String(active.length) },
      ],
      sections: [{
        title: 'OEE by equipment',
        columns: [
          { key: 'equipment', label: 'Equipment' }, { key: 'planned', label: 'Shift time (h)', align: 'right' }, { key: 'plannedDt', label: 'Planned DT (h)', align: 'right' },
          { key: 'unplannedDt', label: 'Unplanned DT (h)', align: 'right' }, { key: 'run', label: 'Run time (h)', align: 'right' }, { key: 'availability', label: 'Availability', align: 'right' },
          { key: 'performance', label: 'Performance', align: 'right' }, { key: 'quality', label: 'Quality', align: 'right' }, { key: 'oee', label: 'OEE', align: 'right' },
          { key: 'good', label: 'Good', align: 'right' }, { key: 'scrap', label: 'Scrap', align: 'right' }, { key: 'remarks', label: 'Remarks' },
        ],
        rows,
      }],
      chart: chartData.length ? { title: 'Availability, performance, quality and OEE (%)', xKey: 'equipment', unit: '%',
        series: [{ key: 'Availability', label: 'Availability' }, { key: 'Performance', label: 'Performance' }, { key: 'Quality', label: 'Quality' }, { key: 'OEE', label: 'OEE' }], data: chartData } : undefined,
      notes,
    };
  }

  // ------------------------------------------------------------------ 4. downtime
  private async downtime(c: Ctx) {
    const nowMs = Date.now();
    const params: any[] = [c.plantId, c.start, c.end];
    let extra = '';
    if (c.equipmentId) { params.push(c.equipmentId); extra = ` AND m.id = $${params.length}`; }
    const ev = await this.db.query(
      `SELECT d.id, d.reason_code, d.started_at, d.ended_at, d.is_planned, d.comments, d.approved_by, m.code, m.name
         FROM downtime_events d JOIN machines m ON m.id = d.machine_id JOIN lines l ON l.id = m.line_id JOIN areas a ON a.id = l.area_id
        WHERE a.plant_id = $1 AND d.started_at < $3 AND COALESCE(d.ended_at, now()) > $2${extra} ORDER BY d.started_at`, params);
    const items = ev.map((e: any) => {
      const s = Math.max(new Date(e.started_at).getTime(), c.start!.getTime());
      const en = Math.min(e.ended_at ? new Date(e.ended_at).getTime() : nowMs, c.end!.getTime(), nowMs);
      return { ...e, ms: Math.max(en - s, 0), ongoing: !e.ended_at };
    });
    const sum = (f: (x: any) => boolean) => items.filter(f).reduce((n: number, x: any) => n + x.ms, 0);
    const unplannedMs = sum((x) => !x.is_planned), plannedMs = sum((x) => x.is_planned);
    const closedUnplanned = items.filter((x: any) => !x.is_planned && !x.ongoing);
    const mttr = closedUnplanned.length ? closedUnplanned.reduce((n: number, x: any) => n + x.ms, 0) / closedUnplanned.length : null;

    const detail: ReportSection = {
      title: 'Downtime events',
      columns: [
        { key: 'machine', label: 'Equipment' }, { key: 'reason', label: 'Reason' }, { key: 'type', label: 'Type' }, { key: 'start', label: 'Start' },
        { key: 'end', label: 'End' }, { key: 'hours', label: 'Duration (h)', align: 'right' }, { key: 'approval', label: 'Approval' }, { key: 'comments', label: 'Comments' },
      ],
      rows: [],
    };
    detail.rows = this.cap(items.map((x: any) => ({
      machine: x.code, reason: x.reason_code, type: x.is_planned ? 'Planned' : 'Unplanned', start: this.dt(x.started_at, c.tz),
      end: x.ongoing ? 'Ongoing' : this.dt(x.ended_at, c.tz), hours: this.hrs(x.ms), approval: x.approved_by ? 'Approved' : 'Pending', comments: x.comments || '',
    })), detail);

    const byReason = new Map<string, { ms: number; n: number }>();
    items.forEach((x: any) => { const k = x.reason_code || '(none)'; const v = byReason.get(k) || { ms: 0, n: 0 }; v.ms += x.ms; v.n += 1; byReason.set(k, v); });
    const totalMs = unplannedMs + plannedMs;
    let cum = 0;
    const pareto = [...byReason.entries()].sort((a, b) => b[1].ms - a[1].ms).map(([reason, v]) => {
      cum += v.ms;
      return { reason, events: v.n, hours: this.hrs(v.ms), share: totalMs ? this.pct(100 * v.ms / totalMs) : 'n/a', cumulative: totalMs ? this.pct(100 * cum / totalMs) : 'n/a', raw: v.ms };
    });
    const byMachine = new Map<string, { n: number; un: number; pl: number }>();
    items.forEach((x: any) => { const v = byMachine.get(x.code) || { n: 0, un: 0, pl: 0 }; v.n += 1; if (x.is_planned) v.pl += x.ms; else v.un += x.ms; byMachine.set(x.code, v); });
    const notes = [
      'Durations are clipped to the selected period and to the current time. Planned and unplanned classification follows the flag recorded on each event.',
      'Events are summed as recorded; overlapping events on the same equipment are counted separately here (the OEE report merges overlaps).',
    ];
    if (!items.length) notes.push('No downtime was recorded for the selected period and filters.');
    return {
      kpis: [
        { label: 'Events', value: String(items.length) }, { label: 'Total downtime (h)', value: this.hrs(totalMs) }, { label: 'Unplanned (h)', value: this.hrs(unplannedMs) },
        { label: 'Planned (h)', value: this.hrs(plannedMs) }, { label: 'Avg repair time (h)', value: mttr === null ? 'n/a' : this.hrs(mttr) },
      ],
      sections: [
        { title: 'Pareto by reason', columns: [{ key: 'reason', label: 'Reason' }, { key: 'events', label: 'Events', align: 'right' }, { key: 'hours', label: 'Hours', align: 'right' }, { key: 'share', label: 'Share', align: 'right' }, { key: 'cumulative', label: 'Cumulative', align: 'right' }], rows: pareto },
        { title: 'By equipment', columns: [{ key: 'machine', label: 'Equipment' }, { key: 'events', label: 'Events', align: 'right' }, { key: 'unplanned', label: 'Unplanned (h)', align: 'right' }, { key: 'planned', label: 'Planned (h)', align: 'right' }],
          rows: [...byMachine.entries()].map(([machine, v]) => ({ machine, events: v.n, unplanned: this.hrs(v.un), planned: this.hrs(v.pl) })) },
        detail,
      ],
      chart: pareto.length ? { title: 'Downtime hours by reason', xKey: 'reason', unit: 'h', series: [{ key: 'hours', label: 'Hours' }], data: pareto.map((p) => ({ reason: p.reason, hours: +(p.raw / 3600000).toFixed(2) })) } : undefined,
      notes,
    };
  }

  // ------------------------------------------------------------------ 5. quality
  private async qualityInspection(c: Ctx) {
    const params: any[] = [c.plantId];
    let w = 'wo.plant_id = $1';
    if (c.start) { params.push(c.start, c.end); w += ` AND q.created_at >= $${params.length - 1} AND q.created_at < $${params.length}`; }
    if (c.workOrderId) { params.push(c.workOrderId); w += ` AND q.work_order_id = $${params.length}`; }
    if (!c.includeUnverified) w += ' AND q.evidence_verified = true';
    const checks = await this.db.query(
      `SELECT q.id, q.created_at, q.serial_number, q.status, q.non_conformance_reason, q.check_parameters, q.evidence_verified, q.inspector_id, wo.wo_number
         FROM quality_checks q JOIN work_orders wo ON wo.id = q.work_order_id WHERE ${w} ORDER BY q.created_at`, params);
    const notes: string[] = [];
    if (!c.includeUnverified) {
      const [x] = await this.db.query(`SELECT count(*)::int AS n FROM quality_checks q JOIN work_orders wo ON wo.id=q.work_order_id WHERE ${w.replace(' AND q.evidence_verified = true', '')} AND q.evidence_verified = false`, params);
      if (x.n > 0) notes.push(`${x.n} inspection${x.n === 1 ? ' is' : 's are'} not evidence-verified and were excluded. Tick "Include unverified entries" to include them.`);
    }
    const names = await this.userNames(checks.map((x: any) => x.inspector_id));
    const passed = checks.filter((x: any) => x.status === 'PASSED').length, rejected = checks.filter((x: any) => x.status === 'REJECTED').length;
    const reasons = new Map<string, number>();
    checks.filter((x: any) => x.status === 'REJECTED').forEach((x: any) => { const k = x.non_conformance_reason || 'Reason not recorded'; reasons.set(k, (reasons.get(k) || 0) + 1); });
    const measure = (p: any) => (p?.measurements || []).map((m: any) => `${m.parameter}=${m.value}${m.unit ? ' ' + m.unit : ''}`).join('; ');
    const detail: ReportSection = {
      title: 'Inspections',
      columns: [{ key: 'time', label: 'Time' }, { key: 'wo', label: 'Work order' }, { key: 'serial', label: 'Serial / sample' }, { key: 'inspector', label: 'Inspector' }, { key: 'result', label: 'Result' }, { key: 'reason', label: 'Rejection reason' }, { key: 'measurements', label: 'Measurements' }, { key: 'verified', label: 'Verified' }],
      rows: [],
    };
    detail.rows = this.cap(checks.map((x: any) => ({
      time: this.dt(x.created_at, c.tz), wo: x.wo_number, serial: x.serial_number || '', inspector: names.get(x.inspector_id) || 'Operator terminal', result: x.status,
      reason: x.non_conformance_reason || '', measurements: measure(x.check_parameters), verified: x.evidence_verified ? 'Yes' : 'No',
    })), detail);

    const dparams: any[] = [c.plantId];
    let dw = 'wo.plant_id = $1';
    if (c.start) { dparams.push(c.start, c.end); dw += ` AND d.reported_at >= $${dparams.length - 1} AND d.reported_at < $${dparams.length}`; }
    if (c.workOrderId) { dparams.push(c.workOrderId); dw += ` AND d.work_order_id = $${dparams.length}`; }
    const devs = await this.db.query(
      `SELECT d.reported_at, d.title, d.severity, d.category, d.status, d.root_cause, wo.wo_number FROM deviations d JOIN work_orders wo ON wo.id = d.work_order_id WHERE ${dw} ORDER BY d.reported_at`, dparams);
    const devSection: ReportSection = {
      title: 'Deviations raised', columns: [{ key: 'time', label: 'Reported' }, { key: 'wo', label: 'Work order' }, { key: 'title', label: 'Title' }, { key: 'severity', label: 'Severity' }, { key: 'category', label: 'Category' }, { key: 'status', label: 'Status' }, { key: 'root', label: 'Root cause' }],
      rows: devs.map((d: any) => ({ time: this.dt(d.reported_at, c.tz), wo: d.wo_number, title: d.title, severity: d.severity, category: d.category, status: d.status, root: d.root_cause || '' })),
    };
    if (!checks.length) notes.push('No inspections were recorded for the selected period and filters.');
    return {
      kpis: [
        { label: 'Inspections', value: String(checks.length) }, { label: 'Passed', value: String(passed) }, { label: 'Rejected', value: String(rejected) },
        { label: 'Pass rate', value: checks.length ? this.pct(100 * passed / checks.length) : 'n/a' }, { label: 'Deviations', value: String(devs.length) },
      ],
      sections: [
        { title: 'Rejection reasons', columns: [{ key: 'reason', label: 'Reason' }, { key: 'count', label: 'Count', align: 'right' }, { key: 'share', label: 'Share', align: 'right' }],
          rows: [...reasons.entries()].sort((a, b) => b[1] - a[1]).map(([reason, n]) => ({ reason, count: n, share: this.pct(100 * n / rejected) })) },
        detail, devSection,
      ],
      chart: reasons.size ? { title: 'Rejections by reason', xKey: 'reason', series: [{ key: 'count', label: 'Rejections' }], data: [...reasons.entries()].sort((a, b) => b[1] - a[1]).map(([reason, n]) => ({ reason, count: n })) } : undefined,
      notes,
    };
  }

  // ------------------------------------------------------------------ 6. material vs BOM
  private async materialVsBom(c: Ctx) {
    const params: any[] = [c.plantId];
    let w = 'wo.plant_id = $1';
    if (c.workOrderId) { params.push(c.workOrderId); w += ` AND wo.id = $${params.length}`; }
    if (c.start) { params.push(c.start, c.end); w += ` AND mc.consumed_at >= $${params.length - 1} AND mc.consumed_at < $${params.length}`; }
    const used = await this.db.query(
      `SELECT wo.id AS wo_id, wo.wo_number, wo.target_quantity, wo.completed_quantity, wo.scrap_quantity, p.sku, p.name AS product_name, mm.material_code, mm.material_name, mb.uom,
              sum(mc.planned_quantity) AS planned, sum(mc.actual_quantity) AS actual
         FROM material_consumptions mc JOIN work_orders wo ON wo.id = mc.work_order_id
         LEFT JOIN products p ON p.id = wo.product_id
         JOIN material_batches mb ON mb.id = mc.material_batch_id JOIN material_master mm ON mm.id = mb.material_id
        WHERE ${w} GROUP BY wo.id, wo.wo_number, wo.target_quantity, wo.completed_quantity, wo.scrap_quantity, p.sku, p.name, mm.material_code, mm.material_name, mb.uom ORDER BY wo.wo_number, mm.material_code`, params);
    const woIds = [...new Set(used.map((r: any) => r.wo_id))];
    const notes: string[] = [];
    const rows: Record<string, any>[] = [];
    let flagged = 0;
    for (const id of woIds) {
      const mine = used.filter((r: any) => r.wo_id === id);
      const first = mine[0];
      const [bom] = await this.db.query(
        `SELECT bom_id, revision, basis_quantity FROM bom_header WHERE parent_material = $1 AND plant_id = $2 AND status = 'RELEASED' AND effective_from <= now()
            AND (effective_to IS NULL OR effective_to >= now()) ORDER BY effective_from DESC, revision DESC LIMIT 1`, [first.sku, c.plantId]);
      const comps = bom ? await this.db.query('SELECT component_material, qty, uom FROM bom_component WHERE bom_id = $1', [bom.bom_id]) : [];
      if (!bom) notes.push(`${first.wo_number}: no released BOM found for ${first.sku}; BOM-expected quantities are not available.`);
      const basis = bom ? Number(bom.basis_quantity || 1) : 1;
      const produced = Number(first.completed_quantity) + Number(first.scrap_quantity);
      const scale = bom ? produced / basis : 0;
      const fullScale = bom ? Number(first.target_quantity) / basis : 0;
      const seen = new Set<string>();
      for (const u of mine) {
        const comp = comps.find((k: any) => k.component_material === u.material_code);
        seen.add(u.material_code);
        const expected = comp ? Number(comp.qty) * scale : null;
        const fullTarget = comp ? Number(comp.qty) * fullScale : null;
        const actual = Number(u.actual);
        const variance = expected === null ? null : actual - expected;
        const vp = expected ? 100 * (actual - expected) / expected : null;
        const beyond = vp !== null && Math.abs(vp) > 5;
        const noneYet = comp && produced === 0;
        if (beyond) flagged += 1;
        rows.push({ wo: u.wo_number, material: `${u.material_code} ${u.material_name}`, uom: u.uom, expected: expected === null ? 'Not in BOM' : this.num(expected, 3), fullTarget: fullTarget === null ? '' : this.num(fullTarget, 3), planned: this.num(u.planned, 3), actual: this.num(actual, 3),
          variance: variance === null ? 'n/a' : this.num(variance, 3), variancePct: this.pct(vp), flag: expected === null ? 'Not in BOM' : noneYet ? 'No units produced yet' : beyond ? (vp! > 0 ? 'Over by more than 5%' : 'Under by more than 5%') : 'Within 5%' });
      }
      for (const k of comps) {
        if (seen.has(k.component_material)) continue;
        rows.push({ wo: first.wo_number, material: k.component_material, uom: k.uom, expected: this.num(Number(k.qty) * scale, 3), fullTarget: this.num(Number(k.qty) * fullScale, 3), planned: 'n/a', actual: '0', variance: this.num(-Number(k.qty) * scale, 3), variancePct: produced ? this.pct(-100) : 'n/a', flag: produced ? 'No consumption recorded' : 'No units produced yet' });
      }
    }
    if (!used.length) notes.push('No material consumption was recorded for the selected period and filters.');
    notes.push('BOM for units produced = BOM line quantity × units produced so far (good + scrap) ÷ the BOM basis quantity; variance is measured against this. "BOM at full target" uses the work order target quantity for reference. Only first-level BOM components are compared; in-house intermediates without dispensing records show as "No consumption recorded". The 5% flag threshold is a fixed reporting aid, not a configured tolerance.');
    return {
      kpis: [
        { label: 'Work orders', value: String(woIds.length) }, { label: 'Material lines', value: String(rows.length) }, { label: 'Lines beyond ±5%', value: String(flagged) },
      ],
      sections: [{
        title: 'Consumption against BOM',
        columns: [{ key: 'wo', label: 'Work order' }, { key: 'material', label: 'Material' }, { key: 'uom', label: 'UoM' }, { key: 'expected', label: 'BOM for units produced', align: 'right' }, { key: 'fullTarget', label: 'BOM at full target', align: 'right' }, { key: 'planned', label: 'Planned (dispensed request)', align: 'right' },
          { key: 'actual', label: 'Actual', align: 'right' }, { key: 'variance', label: 'Variance', align: 'right' }, { key: 'variancePct', label: 'Variance %', align: 'right' }, { key: 'flag', label: 'Flag' }],
        rows,
      }],
      notes,
    };
  }

  // ------------------------------------------------------------------ shared WO helpers
  private async loadWo(c: Ctx) {
    const [wo] = await this.db.query(
      `SELECT wo.*, p.sku, p.name AS product_name, p.uom FROM work_orders wo LEFT JOIN products p ON p.id = wo.product_id WHERE wo.id = $1 AND wo.plant_id = $2`, [c.workOrderId, c.plantId]);
    if (!wo) throw new NotFoundException('Work order not found');
    return wo;
  }
  private async recipeFor(wo: any, plantId: string) {
    const snap = wo.evidence_snapshot?.recipe;
    if (snap) return { recipe: snap, fromSnapshot: true };
    if (wo.recipe_id) {
      const [r] = await this.db.query('SELECT * FROM batch_recipes WHERE id = $1 AND plant_id = $2', [wo.recipe_id, plantId]);
      if (r) return { recipe: r, fromSnapshot: false };
    }
    const [r] = await this.db.query(`SELECT * FROM batch_recipes WHERE product_id = $1 AND plant_id = $2 AND status = 'ACTIVE' ORDER BY created_at DESC LIMIT 1`, [wo.product_id, plantId]);
    return { recipe: r || null, fromSnapshot: false };
  }

  // ------------------------------------------------------------------ 2. work order execution
  private async workOrderExecution(c: Ctx) {
    const wo = await this.loadWo(c);
    const { recipe, fromSnapshot } = await this.recipeFor(wo, c.plantId);
    const hist = await this.db.query('SELECT * FROM order_transition_history WHERE work_order_id = $1 ORDER BY created_at', [wo.id]);
    const logs = await this.db.query(
      `SELECT pl.timestamp, pl.count_good, pl.count_scrap, pl.evidence_verified, m.code FROM production_logs pl LEFT JOIN machines m ON m.id = pl.machine_id WHERE pl.work_order_id = $1 AND pl.plant_id = $2 ORDER BY pl.timestamp`, [wo.id, c.plantId]);
    const mats = await this.db.query(
      `SELECT mm.material_code, mm.material_name, mb.batch_number, mb.uom, mc.planned_quantity, mc.actual_quantity, mc.variance, mc.consumed_at
         FROM material_consumptions mc JOIN material_batches mb ON mb.id = mc.material_batch_id JOIN material_master mm ON mm.id = mb.material_id WHERE mc.work_order_id = $1 ORDER BY mc.consumed_at`, [wo.id]);
    const qc = await this.db.query('SELECT created_at, serial_number, status, non_conformance_reason, evidence_verified, inspector_id FROM quality_checks WHERE work_order_id = $1 ORDER BY created_at', [wo.id]);
    const devs = await this.db.query('SELECT reported_at, title, severity, status FROM deviations WHERE work_order_id = $1 ORDER BY reported_at', [wo.id]);
    const names = await this.userNames([...hist.map((h: any) => h.actor_id), ...qc.map((q: any) => q.inspector_id), wo.created_by]);
    const good = Number(wo.completed_quantity), scrap = Number(wo.scrap_quantity);
    const kv = (k: string, v: any) => ({ field: k, value: v === null || v === undefined || v === '' ? '-' : String(v) });
    const header: ReportSection = {
      title: 'Work order',
      columns: [{ key: 'field', label: 'Field' }, { key: 'value', label: 'Value' }],
      rows: [
        kv('Work order', wo.wo_number), kv('Product', `${wo.sku || ''} ${wo.product_name || ''}`.trim()), kv('Status', wo.status), kv('Target quantity', this.num(wo.target_quantity, 0)),
        kv('Completed (good)', this.num(good, 0)), kv('Scrap', this.num(scrap, 0)), kv('Planned start', this.dt(wo.planned_start, c.tz)), kv('Planned end', this.dt(wo.planned_end, c.tz)),
        kv('Actual start', this.dt(wo.actual_start, c.tz)), kv('Actual end', this.dt(wo.actual_end, c.tz)), kv('Created by', names.get(wo.created_by)),
        kv('Recipe', recipe ? `${recipe.recipe_code} revision ${recipe.version}${fromSnapshot ? ' (as released)' : ''}` : 'No recipe linked'),
      ],
    };
    const timeline: ReportSection = {
      title: 'Status timeline',
      columns: [{ key: 'time', label: 'Time' }, { key: 'action', label: 'Action' }, { key: 'change', label: 'Status change' }, { key: 'actor', label: 'By' }, { key: 'reason', label: 'Reason' }, { key: 'signed', label: 'Re-authenticated' }],
      rows: hist.map((h: any) => ({ time: this.dt(h.created_at, c.tz), action: h.action, change: `${h.from_status} → ${h.to_status}`, actor: names.get(h.actor_id) || '', reason: h.reason || '', signed: h.reauthenticated ? 'Yes' : 'No' })),
    };
    const prod: ReportSection = {
      title: 'Production entries', columns: [{ key: 'time', label: 'Time' }, { key: 'machine', label: 'Machine' }, { key: 'good', label: 'Good', align: 'right' }, { key: 'scrap', label: 'Scrap', align: 'right' }, { key: 'verified', label: 'Verified' }],
      rows: [],
    };
    prod.rows = this.cap(logs.map((l: any) => ({ time: this.dt(l.timestamp, c.tz), machine: l.code || '-', good: this.num(l.count_good, 0), scrap: this.num(l.count_scrap, 0), verified: l.evidence_verified ? 'Yes' : 'No' })), prod);
    const matSection: ReportSection = {
      title: 'Materials consumed', columns: [{ key: 'material', label: 'Material' }, { key: 'batch', label: 'Batch / lot' }, { key: 'uom', label: 'UoM' }, { key: 'planned', label: 'Planned', align: 'right' }, { key: 'actual', label: 'Actual', align: 'right' }, { key: 'variance', label: 'Variance', align: 'right' }, { key: 'time', label: 'Consumed' }],
      rows: mats.map((m: any) => ({ material: `${m.material_code} ${m.material_name}`, batch: m.batch_number, uom: m.uom, planned: this.num(m.planned_quantity, 3), actual: this.num(m.actual_quantity, 3), variance: this.num(m.variance, 3), time: this.dt(m.consumed_at, c.tz) })),
    };
    const qcSection: ReportSection = {
      title: 'Quality checks', columns: [{ key: 'time', label: 'Time' }, { key: 'serial', label: 'Serial / sample' }, { key: 'result', label: 'Result' }, { key: 'reason', label: 'Reason' }, { key: 'inspector', label: 'Inspector' }, { key: 'verified', label: 'Verified' }],
      rows: qc.map((q: any) => ({ time: this.dt(q.created_at, c.tz), serial: q.serial_number || '', result: q.status, reason: q.non_conformance_reason || '', inspector: names.get(q.inspector_id) || 'Operator terminal', verified: q.evidence_verified ? 'Yes' : 'No' })),
    };
    const devSection: ReportSection = {
      title: 'Deviations', columns: [{ key: 'time', label: 'Reported' }, { key: 'title', label: 'Title' }, { key: 'severity', label: 'Severity' }, { key: 'status', label: 'Status' }],
      rows: devs.map((d: any) => ({ time: this.dt(d.reported_at, c.tz), title: d.title, severity: d.severity, status: d.status })),
    };
    const notes: string[] = ['For the full signed electronic batch record use the PDF on the Batch Records page.'];
    if (!hist.length) notes.push('No status history is recorded for this work order (it pre-dates workflow history).');
    return {
      kpis: [
        { label: 'Status', value: wo.status }, { label: 'Completed / target', value: wo.target_quantity ? `${this.num(good, 0)} / ${this.num(wo.target_quantity, 0)}` : 'n/a' },
        { label: 'Completion', value: wo.target_quantity ? this.pct(100 * good / Number(wo.target_quantity)) : 'n/a' }, { label: 'Yield', value: good + scrap ? this.pct(100 * good / (good + scrap)) : 'n/a' },
        { label: 'Deviations', value: String(devs.length) },
      ],
      sections: [header, timeline, prod, matSection, qcSection, devSection],
      notes,
    };
  }

  // ------------------------------------------------------------------ 7. product genealogy
  private async productGenealogy(c: Ctx) {
    const wo = await this.loadWo(c);
    const units = await this.db.query('SELECT serial_number, status, current_operation_no, current_work_center, warehouse_location FROM serialized_units WHERE work_order_id = $1 AND plant_id = $2 ORDER BY serial_number', [wo.id, c.plantId]);
    const ev = await this.db.query(
      `SELECT unit_serial, operation_no, operation_name, component_code, component_name, component_lot, supplier_code, supplier_name, operator_username, inspector_username, dual_signature_verified, quality_status, timestamp
         FROM product_genealogy_events WHERE work_order_id = $1 AND plant_id = $2 ORDER BY unit_serial, operation_no, timestamp`, [wo.id, c.plantId]);
    const lots = new Map<string, any>();
    ev.filter((e: any) => e.component_lot).forEach((e: any) => {
      const k = `${e.component_code}|${e.component_lot}`;
      const v = lots.get(k) || { code: e.component_code, name: e.component_name, lot: e.component_lot, supplier: e.supplier_name || e.supplier_code || '', units: new Set<string>(), first: e.timestamp };
      v.units.add(e.unit_serial); lots.set(k, v);
    });
    const unitSection: ReportSection = {
      title: 'Serialized units', columns: [{ key: 'serial', label: 'Serial' }, { key: 'status', label: 'Status' }, { key: 'op', label: 'Current operation', align: 'right' }, { key: 'wc', label: 'Work center' }, { key: 'loc', label: 'Location' }], rows: [],
    };
    unitSection.rows = this.cap(units.map((u: any) => ({ serial: u.serial_number, status: u.status, op: u.current_operation_no ?? '', wc: u.current_work_center || '', loc: u.warehouse_location || '' })), unitSection);
    const evSection: ReportSection = {
      title: 'Genealogy events', columns: [{ key: 'serial', label: 'Serial' }, { key: 'op', label: 'Op', align: 'right' }, { key: 'opName', label: 'Operation' }, { key: 'component', label: 'Component' }, { key: 'lot', label: 'Lot' },
        { key: 'supplier', label: 'Supplier' }, { key: 'operator', label: 'Operator' }, { key: 'inspector', label: 'Inspector' }, { key: 'dual', label: 'Dual signed' }, { key: 'quality', label: 'Quality' }, { key: 'time', label: 'Time' }], rows: [],
    };
    evSection.rows = this.cap(ev.map((e: any) => ({
      serial: e.unit_serial, op: e.operation_no, opName: e.operation_name || '', component: e.component_code ? `${e.component_code} ${e.component_name || ''}`.trim() : '', lot: e.component_lot || '',
      supplier: e.supplier_name || e.supplier_code || '', operator: e.operator_username || '', inspector: e.inspector_username || '', dual: e.dual_signature_verified ? 'Yes' : 'No', quality: e.quality_status || '', time: this.dt(e.timestamp, c.tz),
    })), evSection);
    const notes: string[] = [];
    if (!units.length) notes.push('No serialized units are recorded for this work order.');
    if (!ev.length) notes.push('No genealogy events are recorded for this work order.');
    return {
      kpis: [
        { label: 'Work order', value: wo.wo_number }, { label: 'Units', value: String(units.length) }, { label: 'Events', value: String(ev.length) },
        { label: 'Component lots', value: String(lots.size) }, { label: 'Suppliers', value: String(new Set([...lots.values()].map((l) => l.supplier).filter(Boolean)).size) },
      ],
      sections: [
        { title: 'Component lots used (forward trace starting point)', columns: [{ key: 'code', label: 'Component' }, { key: 'lot', label: 'Lot' }, { key: 'supplier', label: 'Supplier' }, { key: 'units', label: 'Units using lot', align: 'right' }, { key: 'first', label: 'First used' }],
          rows: [...lots.values()].map((l) => ({ code: `${l.code} ${l.name || ''}`.trim(), lot: l.lot, supplier: l.supplier, units: l.units.size, first: this.dt(l.first, c.tz) })) },
        unitSection, evSection,
      ],
      notes,
    };
  }

  // ------------------------------------------------------------------ 8. recipe execution & sign-off
  private async recipeExecution(c: Ctx) {
    const wo = await this.loadWo(c);
    const { recipe, fromSnapshot } = await this.recipeFor(wo, c.plantId);
    const notes: string[] = [];
    const steps: any[] = Array.isArray(recipe?.process_instructions) ? recipe.process_instructions : [];
    const ev = await this.db.query(
      `SELECT unit_serial, operation_no, operator_username, inspector_username, dual_signature_verified, timestamp FROM product_genealogy_events WHERE work_order_id = $1 AND plant_id = $2`, [wo.id, c.plantId]);
    const stepRows = steps.map((s, i) => {
      const op = Number(s.operation_no ?? s.step ?? i + 1);
      const mine = ev.filter((e: any) => Number(e.operation_no) === op);
      const last = mine.length ? mine.reduce((a: any, b: any) => (new Date(a.timestamp) > new Date(b.timestamp) ? a : b)) : null;
      const uniq = (f: (e: any) => string) => [...new Set(mine.map(f).filter(Boolean))].join(', ');
      return {
        op, name: s.operation_name ?? s.operation ?? s.name ?? '', role: s.signoff_role || '', units: new Set(mine.map((e: any) => e.unit_serial)).size, events: mine.length,
        operators: uniq((e) => e.operator_username), inspectors: uniq((e) => e.inspector_username), dual: mine.filter((e: any) => e.dual_signature_verified).length, last: last ? this.dt(last.timestamp, c.tz) : 'Not executed',
      };
    });
    const hist = await this.db.query('SELECT * FROM order_transition_history WHERE work_order_id = $1 ORDER BY created_at', [wo.id]);
    const evidence = await this.db.query('SELECT * FROM order_evidence WHERE work_order_id = $1 ORDER BY recorded_at', [wo.id]);
    const names = await this.userNames([...hist.map((h: any) => h.actor_id), ...evidence.map((e: any) => e.actor_id), wo.evidence_snapshot?.releasedBy]);
    const latest = new Map<string, any>();
    evidence.forEach((e: any) => latest.set(e.requirement_id, e));
    const reqs: any[] = Array.isArray(wo.evidence_snapshot?.requirements) ? wo.evidence_snapshot.requirements : [];
    const signed = hist.filter((h: any) => h.reauthenticated);

    if (!recipe) notes.push('No recipe is linked to this work order.');
    else if (!fromSnapshot) notes.push('This order has no release snapshot; the recipe shown is the currently linked or active revision, which may differ from what was used.');
    if (!reqs.length) notes.push('No evidence checklist was captured for this work order (it was not released through the checklist workflow).');
    const executed = stepRows.filter((r) => r.events > 0).length;
    return {
      kpis: [
        { label: 'Recipe', value: recipe ? `${recipe.recipe_code} rev ${recipe.version}` : 'n/a' }, { label: 'Steps executed', value: `${executed} / ${stepRows.length}` },
        { label: 'Checklist items', value: String(reqs.length) }, { label: 'Signed actions', value: String(signed.length) },
      ],
      sections: [
        { title: 'Recipe steps and execution', columns: [{ key: 'op', label: 'Step', align: 'right' }, { key: 'name', label: 'Operation' }, { key: 'role', label: 'Required sign-off' }, { key: 'units', label: 'Units', align: 'right' }, { key: 'events', label: 'Events', align: 'right' },
          { key: 'operators', label: 'Operators' }, { key: 'inspectors', label: 'Inspectors' }, { key: 'dual', label: 'Dual-signed', align: 'right' }, { key: 'last', label: 'Last executed' }], rows: stepRows },
        { title: 'Workflow signatures and status changes', columns: [{ key: 'time', label: 'Time' }, { key: 'action', label: 'Action' }, { key: 'change', label: 'Status change' }, { key: 'actor', label: 'By' }, { key: 'signed', label: 'Re-authenticated' }, { key: 'reason', label: 'Reason' }],
          rows: hist.map((h: any) => ({ time: this.dt(h.created_at, c.tz), action: h.action, change: `${h.from_status} → ${h.to_status}`, actor: names.get(h.actor_id) || '', signed: h.reauthenticated ? 'Yes' : 'No', reason: h.reason || '' })) },
        { title: 'Evidence checklist', columns: [{ key: 'id', label: 'Item' }, { key: 'phase', label: 'Phase' }, { key: 'label', label: 'Requirement' }, { key: 'outcome', label: 'Outcome' }, { key: 'notes', label: 'Notes' }, { key: 'by', label: 'Recorded by' }, { key: 'time', label: 'Recorded' }],
          rows: reqs.map((r: any) => { const e = latest.get(r.id); return { id: r.id, phase: r.phase === 'PRE_START' ? 'Before start' : 'Execution', label: r.label, outcome: e ? e.outcome : 'Not recorded', notes: e?.details?.notes || '', by: e ? names.get(e.actor_id) || '' : '', time: e ? this.dt(e.recorded_at, c.tz) : '' }; }) },
      ],
      notes,
    };
  }
}
