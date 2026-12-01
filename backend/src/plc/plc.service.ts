import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { randomUUID } from 'crypto';
import { currentAccess, currentPlant } from '../auth/access-context';
import { appMode } from '../auth/security-config';
import { PLC_DATA_TYPES, WAVEFORMS } from './drivers/driver';
import { ConnRow, PlcEngineService, isSimulated } from './plc-engine.service';
import { assertHostAllowed, physicalConnectionsEnabled, validateHostSyntax } from './plc-network-policy';
import { LIMITS, MES_PARAMETERS, PROTOCOLS, descriptorFor, normalizeParams, normalizeSim, validateTagAddress } from './plc-protocols';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 _.\-]{0,99}$/;

@Injectable()
export class PlcService {
  constructor(private db: DataSource, private engine: PlcEngineService) {}

  /** Page show/hide per plant is handled by the platform's page visibility (Super Admin); roles are enforced by the controller. */
  private async gate() { currentPlant(); }
  private id(v: string, what: string) {
    if (!UUID.test(String(v))) throw new BadRequestException(`Invalid ${what}`);
    return v;
  }

  private async audit(action: string, target: string | null, connectionId: string | null, status: string, details: any) {
    const a = currentAccess();
    await this.db.query(
      'INSERT INTO plc_audit(plant_id, user_id, username, connection_id, action, target, status, details) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [currentPlant(), a.sub, a.username, connectionId, action, target, status, details]);
  }

  private async machineInPlant(machineId: any): Promise<string | null> {
    if (machineId === undefined || machineId === null || machineId === '') return null;
    this.id(machineId, 'equipment');
    const [m] = await this.db.query('SELECT m.id FROM machines m JOIN lines l ON l.id=m.line_id JOIN areas a ON a.id=l.area_id WHERE m.id=$1 AND a.plant_id=$2', [machineId, currentPlant()]);
    if (!m) throw new NotFoundException('Equipment not found in this plant');
    return m.id;
  }

  private connOut(r: any) {
    return {
      id: r.id, name: r.name, description: r.description || '', protocol: r.protocol, host: r.host, port: r.port, params: r.params || {},
      scanRateMs: r.scan_rate_ms, mode: r.mode, enabled: r.enabled, equipmentId: r.equipment_id, tagCount: r.tag_count !== undefined ? Number(r.tag_count) : undefined,
      lastStatus: r.last_status, lastError: r.last_error, lastLatencyMs: r.last_latency_ms, lastStatusAt: r.last_status_at,
    };
  }
  private tagOut(r: any) {
    return {
      id: r.id, connectionId: r.connection_id, name: r.name, address: r.address, dataType: r.data_type, scale: Number(r.scale_factor), offset: Number(r.offset_value),
      unit: r.unit || '', accessMode: r.access_mode, mesParameter: r.mes_parameter, equipmentId: r.equipment_id, simulator: r.simulator || null,
    };
  }

  // ------------------------------------------------------------------ meta
  async protocols() {
    await this.gate();
    return {
      protocols: PROTOCOLS, dataTypes: PLC_DATA_TYPES, waveforms: WAVEFORMS, mesParameters: MES_PARAMETERS, limits: LIMITS,
      deployment: { appMode, physicalConnectionsEnabled: physicalConnectionsEnabled() },
    };
  }

  // ------------------------------------------------------------------ connections
  async listConnections() {
    await this.gate();
    const rows = await this.db.query(
      `SELECT c.*, (SELECT count(*) FROM plc_tags t WHERE t.connection_id = c.id) AS tag_count FROM plc_connections c WHERE c.plant_id = $1 ORDER BY c.name`, [currentPlant()]);
    return rows.map((r: any) => this.connOut(r));
  }

  private async loadOwned(id: string): Promise<any> {
    this.id(id, 'connection');
    const [r] = await this.db.query('SELECT * FROM plc_connections WHERE id=$1 AND plant_id=$2', [id, currentPlant()]);
    if (!r) throw new NotFoundException('Connection not found');
    return r;
  }

  private async normalizeConnection(body: any, existing?: any) {
    const protocol = existing ? existing.protocol : String(body?.protocol || '');
    const desc = descriptorFor(protocol);
    if (!desc) throw new BadRequestException(`Protocol must be one of ${PROTOCOLS.map((p) => p.protocol).join(', ')}`);
    const name = String(body?.name ?? existing?.name ?? '').trim();
    if (!NAME.test(name)) throw new BadRequestException('Name: 1-100 characters; letters, numbers, space, - _ . only');
    const scanRateMs = body?.scanRateMs === undefined ? (existing?.scan_rate_ms ?? 1000) : Number(body.scanRateMs);
    if (!Number.isInteger(scanRateMs) || scanRateMs < LIMITS.minScanMs || scanRateMs > LIMITS.maxScanMs) throw new BadRequestException(`Scan rate must be between ${LIMITS.minScanMs} and ${LIMITS.maxScanMs} ms`);
    let mode = String(body?.mode ?? existing?.mode ?? 'SIMULATION');
    if (!['SIMULATION', 'LIVE'].includes(mode)) throw new BadRequestException('Mode must be SIMULATION or LIVE');
    if (protocol === 'SIMULATOR') mode = 'SIMULATION';
    const description = String(body?.description ?? existing?.description ?? '').slice(0, 500);
    let host = '', port: number | null = null;
    if (desc.needsNetwork) {
      host = validateHostSyntax(String(body?.host ?? existing?.host ?? ''));
      port = body?.port === undefined || body?.port === '' ? (existing?.port ?? desc.defaultPort) : Number(body.port);
      if (!Number.isInteger(port as number) || (port as number) < 1 || (port as number) > 65535) throw new BadRequestException('Port must be between 1 and 65535');
    }
    const params = normalizeParams(protocol, body?.params ?? existing?.params ?? {});
    const equipmentId = body?.equipmentId !== undefined ? await this.machineInPlant(body.equipmentId) : existing?.equipment_id ?? null;
    return { protocol, name, description, scanRateMs, mode, host, port, params, equipmentId, needsNetwork: desc.needsNetwork };
  }

  async createConnection(body: any) {
    await this.gate();
    const n = await this.normalizeConnection(body);
    const [{ count }] = await this.db.query('SELECT count(*)::int AS count FROM plc_connections WHERE plant_id=$1', [currentPlant()]);
    if (count >= LIMITS.connectionsPerPlant) throw new BadRequestException(`A plant can have at most ${LIMITS.connectionsPerPlant} connections`);
    const id = randomUUID();
    try {
      await this.db.query(
        `INSERT INTO plc_connections(id, plant_id, name, description, protocol, host, port, params, scan_rate_ms, mode, enabled, equipment_id, created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,false,$11,$12)`,
        [id, currentPlant(), n.name, n.description, n.protocol, n.host, n.port, n.params, n.scanRateMs, n.mode, n.equipmentId, currentAccess().sub]);
    } catch (e: any) {
      if (e.code === '23505') throw new ConflictException('A connection with this name already exists');
      throw e;
    }
    await this.audit('CONNECTION_CREATED', n.name, id, 'SUCCESS', { protocol: n.protocol, host: n.host, port: n.port, mode: n.mode });
    return this.connOut(await this.loadOwned(id));
  }

  async updateConnection(id: string, body: any) {
    await this.gate();
    const existing = await this.loadOwned(id);
    const n = await this.normalizeConnection(body, existing);
    if (existing.enabled && n.mode === 'LIVE' && n.needsNetwork) await assertHostAllowed(n.host, n.port || 0);
    try {
      await this.db.query(
        `UPDATE plc_connections SET name=$2, description=$3, host=$4, port=$5, params=$6, scan_rate_ms=$7, mode=$8, equipment_id=$9, updated_at=now() WHERE id=$1`,
        [id, n.name, n.description, n.host, n.port, n.params, n.scanRateMs, n.mode, n.equipmentId]);
    } catch (e: any) {
      if (e.code === '23505') throw new ConflictException('A connection with this name already exists');
      throw e;
    }
    const modeChanged = existing.mode !== n.mode;
    await this.audit(modeChanged ? 'CONNECTION_MODE_CHANGED' : 'CONNECTION_UPDATED', n.name, id, 'SUCCESS',
      { from: { host: existing.host, port: existing.port, mode: existing.mode, scanRateMs: existing.scan_rate_ms }, to: { host: n.host, port: n.port, mode: n.mode, scanRateMs: n.scanRateMs } });
    await this.engine.reload(id);
    return this.connOut(await this.loadOwned(id));
  }

  async deleteConnection(id: string) {
    await this.gate();
    const c = await this.loadOwned(id);
    await this.engine.stop(id);
    await this.db.query('DELETE FROM plc_connections WHERE id=$1 AND plant_id=$2', [id, currentPlant()]);
    await this.audit('CONNECTION_DELETED', c.name, null, 'SUCCESS', { protocol: c.protocol, host: c.host });
    return { success: true };
  }

  async setEnabled(id: string, enabled: boolean) {
    await this.gate();
    const c = await this.loadOwned(id);
    if (enabled && c.mode === 'LIVE' && c.protocol !== 'SIMULATOR') await assertHostAllowed(c.host, c.port || 0);
    await this.db.query('UPDATE plc_connections SET enabled=$2, last_status=$3, last_error=NULL, updated_at=now() WHERE id=$1', [id, enabled, enabled ? 'CONNECTING' : null]);
    await this.audit(enabled ? 'CONNECTION_ENABLED' : 'CONNECTION_DISABLED', c.name, id, 'SUCCESS', { mode: c.mode });
    await this.engine.reload(id);
    return this.connOut(await this.loadOwned(id));
  }

  async testConnection(id: string) {
    await this.gate();
    const c = await this.loadOwned(id);
    const row: ConnRow = { id: c.id, plant_id: c.plant_id, name: c.name, protocol: c.protocol, host: c.host, port: c.port, params: c.params || {}, scan_rate_ms: c.scan_rate_ms, mode: c.mode, enabled: c.enabled };
    const result = await this.engine.test(row, await this.engine.loadTagDefs(id));
    await this.audit('CONNECTION_TESTED', c.name, id, result.success ? 'SUCCESS' : 'FAILED', { message: result.message, simulated: isSimulated(row), latencyMs: result.latencyMs });
    return { ...result, simulated: isSimulated(row) };
  }

  // ------------------------------------------------------------------ tags
  async listTags(connId: string) {
    await this.gate();
    await this.loadOwned(connId);
    const rows = await this.db.query('SELECT * FROM plc_tags WHERE connection_id=$1 ORDER BY name', [connId]);
    return rows.map((r: any) => this.tagOut(r));
  }

  private async normalizeTag(conn: any, body: any, existing?: any) {
    const name = String(body?.name ?? existing?.name ?? '').trim();
    if (!NAME.test(name)) throw new BadRequestException('Tag name: 1-100 characters; letters, numbers, space, - _ . only');
    const dataType = String(body?.dataType ?? existing?.data_type ?? '');
    const address = String(body?.address ?? existing?.address ?? '').trim();
    if (conn.protocol !== 'SIMULATOR') {
      if (!address) throw new BadRequestException('Address is required');
      validateTagAddress(conn.protocol, address, dataType as any);
    } else if (!PLC_DATA_TYPES.includes(dataType as any)) {
      throw new BadRequestException(`Data type must be one of ${PLC_DATA_TYPES.join(', ')}`);
    }
    const scale = body?.scale === undefined || body?.scale === '' ? Number(existing?.scale_factor ?? 1) : Number(body.scale);
    const offset = body?.offset === undefined || body?.offset === '' ? Number(existing?.offset_value ?? 0) : Number(body.offset);
    if (!Number.isFinite(scale) || scale === 0) throw new BadRequestException('Scale must be a non-zero number');
    if (!Number.isFinite(offset)) throw new BadRequestException('Offset must be a number');
    if (dataType === 'BOOL' && (scale !== 1 || offset !== 0)) throw new BadRequestException('Scaling does not apply to BOOL tags');
    const unit = String(body?.unit ?? existing?.unit ?? '').trim().slice(0, 20);
    const mes = body?.mesParameter === undefined ? existing?.mes_parameter ?? null : (body.mesParameter || null);
    if (mes !== null && !(MES_PARAMETERS as readonly string[]).includes(mes)) throw new BadRequestException(`MES parameter must be one of ${MES_PARAMETERS.join(', ')}`);
    const simulator = body?.simulator !== undefined ? normalizeSim(body.simulator) : existing?.simulator ?? null;
    const equipmentId = body?.equipmentId !== undefined ? await this.machineInPlant(body.equipmentId) : existing?.equipment_id ?? null;
    return { name, dataType, address, scale, offset, unit, mes, simulator, equipmentId };
  }

  async createTag(connId: string, body: any) {
    await this.gate();
    const conn = await this.loadOwned(connId);
    const n = await this.normalizeTag(conn, body);
    const [{ perConn }] = await this.db.query('SELECT count(*)::int AS "perConn" FROM plc_tags WHERE connection_id=$1', [connId]);
    const [{ perPlant }] = await this.db.query('SELECT count(*)::int AS "perPlant" FROM plc_tags WHERE plant_id=$1', [currentPlant()]);
    if (perConn >= LIMITS.tagsPerConnection) throw new BadRequestException(`A connection can have at most ${LIMITS.tagsPerConnection} tags`);
    if (perPlant >= LIMITS.tagsPerPlant) throw new BadRequestException(`A plant can have at most ${LIMITS.tagsPerPlant} tags`);
    const id = randomUUID();
    try {
      await this.db.query(
        `INSERT INTO plc_tags(id, connection_id, plant_id, name, address, data_type, scale_factor, offset_value, unit, access_mode, mes_parameter, equipment_id, simulator)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'READ',$10,$11,$12)`,
        [id, connId, currentPlant(), n.name, n.address, n.dataType, n.scale, n.offset, n.unit, n.mes, n.equipmentId, n.simulator]);
    } catch (e: any) {
      if (e.code === '23505') throw new ConflictException('A tag with this name already exists on this connection');
      throw e;
    }
    await this.audit('TAG_CREATED', `${conn.name}/${n.name}`, connId, 'SUCCESS', { address: n.address, dataType: n.dataType });
    await this.engine.reload(connId);
    const [r] = await this.db.query('SELECT * FROM plc_tags WHERE id=$1', [id]);
    return this.tagOut(r);
  }

  async updateTag(connId: string, tagId: string, body: any) {
    await this.gate();
    const conn = await this.loadOwned(connId);
    this.id(tagId, 'tag');
    const [existing] = await this.db.query('SELECT * FROM plc_tags WHERE id=$1 AND connection_id=$2', [tagId, connId]);
    if (!existing) throw new NotFoundException('Tag not found');
    const n = await this.normalizeTag(conn, body, existing);
    try {
      await this.db.query(
        `UPDATE plc_tags SET name=$2, address=$3, data_type=$4, scale_factor=$5, offset_value=$6, unit=$7, mes_parameter=$8, equipment_id=$9, simulator=$10, updated_at=now() WHERE id=$1`,
        [tagId, n.name, n.address, n.dataType, n.scale, n.offset, n.unit, n.mes, n.equipmentId, n.simulator]);
    } catch (e: any) {
      if (e.code === '23505') throw new ConflictException('A tag with this name already exists on this connection');
      throw e;
    }
    await this.audit('TAG_UPDATED', `${conn.name}/${n.name}`, connId, 'SUCCESS', { from: { address: existing.address, dataType: existing.data_type }, to: { address: n.address, dataType: n.dataType } });
    await this.engine.reload(connId);
    const [r] = await this.db.query('SELECT * FROM plc_tags WHERE id=$1', [tagId]);
    return this.tagOut(r);
  }

  async deleteTag(connId: string, tagId: string) {
    await this.gate();
    const conn = await this.loadOwned(connId);
    this.id(tagId, 'tag');
    const [t] = await this.db.query('DELETE FROM plc_tags WHERE id=$1 AND connection_id=$2 RETURNING name', [tagId, connId]);
    if (!t) throw new NotFoundException('Tag not found');
    await this.audit('TAG_DELETED', `${conn.name}/${t.name}`, connId, 'SUCCESS', {});
    await this.engine.reload(connId);
    return { success: true };
  }

  // ------------------------------------------------------------------ live + audit
  async live() {
    await this.gate();
    const conns = await this.db.query('SELECT * FROM plc_connections WHERE plant_id=$1 ORDER BY name', [currentPlant()]);
    const tags = await this.db.query('SELECT * FROM plc_tags WHERE plant_id=$1 ORDER BY name', [currentPlant()]);
    return {
      generatedAt: new Date().toISOString(),
      connections: conns.map((c: any) => {
        const snap = this.engine.snapshot(c.id);
        const simulated = isSimulated({ protocol: c.protocol, mode: c.mode });
        const status = !c.enabled ? 'DISABLED' : snap?.status || 'CONNECTING';
        return {
          ...this.connOut(c), simulated, status, latencyMs: snap?.latencyMs ?? null, lastError: snap?.lastError ?? c.last_error ?? null, lastOkAt: snap?.lastOkAt ?? null,
          tags: tags.filter((t: any) => t.connection_id === c.id).map((t: any) => {
            const v = snap?.values[t.id];
            return { ...this.tagOut(t), value: v ? v.value : null, quality: v ? v.quality : 'NO_DATA', timestamp: v ? v.timestamp : null, error: v?.error || null, simulated };
          }),
        };
      }),
    };
  }

  /** Live tag values mapped to one machine (tag-level or connection-level equipment). Read-only, active plant only. */
  async liveForMachine(machineId: string) {
    const all = await this.live();
    const tags: any[] = [];
    for (const c of all.connections) {
      if (!c.enabled) continue;
      for (const t of c.tags) {
        if ((t.equipmentId || c.equipmentId) !== machineId) continue;
        tags.push({
          id: t.id, name: t.name, mesParameter: t.mesParameter, unit: t.unit, dataType: t.dataType,
          value: t.value, quality: t.quality, timestamp: t.timestamp, simulated: t.simulated,
          connection: c.name, connectionStatus: c.status,
        });
      }
    }
    return { generatedAt: all.generatedAt, machineId, tags };
  }

  async auditLog(limit = 50) {
    await this.gate();
    const n = Math.min(Math.max(Number.isFinite(limit) ? limit : 50, 1), 500);
    const rows = await this.db.query(
      'SELECT id, created_at AS timestamp, action, target, username AS "user", status, details FROM plc_audit WHERE plant_id=$1 ORDER BY created_at DESC LIMIT $2', [currentPlant(), n]);
    return rows;
  }
}
