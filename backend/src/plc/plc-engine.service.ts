import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { PlcConnectionDef, PlcDriver, PlcTagDef, TagReading, TestResult } from './drivers/driver';
import { SimulatorDriver } from './drivers/simulator.driver';
import { ModbusTcpDriver } from './drivers/modbus-tcp.driver';
import { assertHostAllowed } from './plc-network-policy';

export interface ConnRow {
  id: string; plant_id: string; name: string; protocol: string; host: string; port: number | null;
  params: Record<string, any>; scan_rate_ms: number; mode: 'SIMULATION' | 'LIVE'; enabled: boolean;
}
export type ConnStatus = 'CONNECTING' | 'CONNECTED' | 'DEGRADED' | 'OFFLINE';
interface CachedValue { value: number | boolean | null; quality: 'GOOD' | 'BAD'; at: number; error?: string }
interface State {
  conn: ConnRow; tags: PlcTagDef[]; status: ConnStatus; failures: number; latencyMs: number | null;
  lastError: string | null; lastOkAt: number | null; values: Map<string, CachedValue>;
  timer: NodeJS.Timeout | null; running: boolean; simulated: boolean; generation: number;
}
export interface Snapshot {
  status: ConnStatus; latencyMs: number | null; lastError: string | null; lastOkAt: string | null; simulated: boolean;
  values: Record<string, { value: number | boolean | null; quality: 'GOOD' | 'BAD' | 'STALE'; timestamp: string | null; error?: string }>;
}

export const isSimulated = (c: Pick<ConnRow, 'protocol' | 'mode'>) => c.protocol === 'SIMULATOR' || c.mode === 'SIMULATION';

@Injectable()
export class PlcEngineService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('PlcEngine');
  private states = new Map<string, State>();
  private simulator = new SimulatorDriver();
  private drivers = new Map<string, PlcDriver>([['MODBUS_TCP', new ModbusTcpDriver()]]);
  private generation = 0;

  constructor(private db: DataSource) {}

  onApplicationBootstrap() {
    // the schema is created asynchronously at start-up; give it a moment, then retry once
    setTimeout(() => this.reloadAll().catch(() => setTimeout(() => this.reloadAll().catch((e) => this.log.warn(`PLC engine could not start: ${e.message}`)), 15000)), 8000);
  }
  async onModuleDestroy() {
    for (const id of [...this.states.keys()]) await this.stop(id);
  }

  // ------------------------------------------------------------ loading
  private async loadConn(id: string): Promise<ConnRow | null> {
    const [r] = await this.db.query('SELECT id, plant_id, name, protocol, host, port, params, scan_rate_ms, mode, enabled FROM plc_connections WHERE id = $1', [id]);
    return r || null;
  }
  async loadTagDefs(connId: string): Promise<PlcTagDef[]> {
    const rows = await this.db.query('SELECT id, name, address, data_type, scale_factor, offset_value, simulator FROM plc_tags WHERE connection_id = $1 ORDER BY name', [connId]);
    return rows.map((r: any) => ({ id: r.id, name: r.name, address: r.address, dataType: r.data_type, scale: Number(r.scale_factor), offset: Number(r.offset_value), simulator: r.simulator || undefined }));
  }
  async reloadAll() {
    const rows = await this.db.query('SELECT id FROM plc_connections WHERE enabled = true');
    for (const r of rows) await this.reload(r.id);
    this.log.log(`PLC engine started ${rows.length} connection(s)`);
  }

  /** (Re)starts the poller for a connection after any change; stops it if disabled or deleted. */
  async reload(connId: string) {
    await this.stop(connId);
    const conn = await this.loadConn(connId);
    if (!conn || !conn.enabled) return;
    const st: State = {
      conn, tags: await this.loadTagDefs(connId), status: 'CONNECTING', failures: 0, latencyMs: null, lastError: null, lastOkAt: null,
      values: new Map(), timer: null, running: false, simulated: isSimulated(conn), generation: ++this.generation,
    };
    this.states.set(connId, st);
    this.schedule(st, 0);
  }
  async stop(connId: string) {
    const st = this.states.get(connId);
    if (st?.timer) clearTimeout(st.timer);
    this.states.delete(connId);
    await this.simulator.close(connId);
    for (const d of this.drivers.values()) await d.close(connId);
  }

  // ------------------------------------------------------------ polling
  private schedule(st: State, delay: number) {
    st.timer = setTimeout(() => { this.poll(st).catch(() => undefined); }, delay);
  }
  private def(conn: ConnRow, host: string): PlcConnectionDef {
    return { id: conn.id, protocol: conn.protocol, host, port: conn.port || 0, params: conn.params || {}, timeoutMs: Number(conn.params?.timeoutMs) || 3000 };
  }

  private async poll(st: State) {
    if (st.running || this.states.get(st.conn.id) !== st) return;
    st.running = true;
    const { conn } = st;
    try {
      let readings: TagReading[];
      const t0 = Date.now();
      if (st.simulated) {
        readings = await this.simulator.read(this.def(conn, ''), st.tags);
      } else {
        const addrs = await assertHostAllowed(conn.host, conn.port || 0);
        const driver = this.drivers.get(conn.protocol);
        if (!driver) throw new Error(`No driver for protocol ${conn.protocol}`);
        readings = await driver.read(this.def(conn, addrs[0]), st.tags);
      }
      st.latencyMs = Date.now() - t0;
      const byId = new Map(st.tags.map((t) => [t.id, t]));
      const now = Date.now();
      for (const r of readings) {
        const tag = byId.get(r.tagId);
        if (!tag) continue;
        let value = r.value;
        if (r.quality === 'GOOD' && typeof value === 'number') value = Number((value * tag.scale + tag.offset).toFixed(6));
        st.values.set(r.tagId, { value, quality: r.quality, at: now, error: r.error });
      }
      st.failures = 0;
      st.lastError = null;
      st.lastOkAt = now;
      await this.setStatus(st, 'CONNECTED');
    } catch (e: any) {
      st.failures += 1;
      st.lastError = String(e?.message || e).slice(0, 300);
      await this.setStatus(st, st.failures >= 3 ? 'OFFLINE' : 'DEGRADED');
    } finally {
      st.running = false;
      if (this.states.get(conn.id) === st) {
        const scan = Math.max(500, conn.scan_rate_ms || 1000);
        const delay = st.status === 'OFFLINE' ? Math.min(30000, scan * Math.pow(2, Math.min(st.failures - 2, 5))) : scan;
        this.schedule(st, delay);
      }
    }
  }

  private async setStatus(st: State, status: ConnStatus) {
    const changed = st.status !== status;
    const wasOffline = st.status === 'OFFLINE';
    st.status = status;
    if (!changed) return;
    try {
      await this.db.query('UPDATE plc_connections SET last_status=$2, last_error=$3, last_latency_ms=$4, last_status_at=now() WHERE id=$1', [st.conn.id, status, st.lastError, st.latencyMs]);
      // audit only meaningful transitions (not every flicker through DEGRADED)
      if (status === 'CONNECTED' || status === 'OFFLINE') {
        await this.db.query(
          `INSERT INTO plc_audit(plant_id, user_id, username, connection_id, action, target, status, details) VALUES($1,NULL,'system',$2,$3,$4,$5,$6)`,
          [st.conn.plant_id, st.conn.id, status === 'CONNECTED' ? (wasOffline ? 'RECONNECTED' : 'CONNECTED') : 'CONNECTION_LOST', st.conn.name, 'SUCCESS', { error: st.lastError, simulated: st.simulated }]);
      }
    } catch { /* status persistence must never break polling */ }
  }

  // ------------------------------------------------------------ queries
  snapshot(connId: string): Snapshot | null {
    const st = this.states.get(connId);
    if (!st) return null;
    const staleAfter = Math.max(3000, (st.conn.scan_rate_ms || 1000) * 3);
    const now = Date.now();
    const values: Snapshot['values'] = {};
    for (const [id, v] of st.values) {
      const stale = now - v.at > staleAfter;
      values[id] = { value: v.value, quality: v.quality === 'GOOD' && stale ? 'STALE' : v.quality, timestamp: new Date(v.at).toISOString(), error: v.error };
    }
    return { status: st.status, latencyMs: st.latencyMs, lastError: st.lastError, lastOkAt: st.lastOkAt ? new Date(st.lastOkAt).toISOString() : null, simulated: st.simulated, values };
  }

  async test(conn: ConnRow, tags: PlcTagDef[]): Promise<TestResult> {
    if (isSimulated(conn)) return this.simulator.test(this.def(conn, ''), tags);
    const t0 = Date.now();
    let addrs: string[];
    try {
      addrs = await assertHostAllowed(conn.host, conn.port || 0);
    } catch (e: any) {
      const message = e?.response?.message || e?.message || 'Not allowed';
      return { success: false, latencyMs: 0, message, steps: [{ step: 'Allowed by policy', ok: false, ms: Date.now() - t0, message }] };
    }
    const driver = this.drivers.get(conn.protocol);
    if (!driver) return { success: false, latencyMs: 0, message: `No driver for ${conn.protocol}`, steps: [] };
    const r = await driver.test(this.def(conn, addrs[0]), tags);
    return { ...r, steps: [{ step: 'Allowed by policy', ok: true, ms: Date.now() - t0, message: `Resolved to ${addrs.join(', ')}` }, ...r.steps] };
  }
}
