import ModbusRTU from 'modbus-serial';
import { PlcConnectionDef, PlcDataType, PlcDriver, PlcTagDef, ProtocolDescriptor, TagReading, TestResult, TestStep } from './driver';

export type ModbusArea = 'HR' | 'IR' | 'C' | 'DI';
export interface ParsedAddress { area: ModbusArea; offset: number }

export const MODBUS_DESCRIPTOR: ProtocolDescriptor = {
  protocol: 'MODBUS_TCP', label: 'Modbus TCP', defaultPort: 502, needsNetwork: true,
  description: 'Read-only Modbus TCP master. Works with most PLCs, drives, meters and gateways.',
  addressHelp: 'Use HR:100 (holding register), IR:100 (input register), C:0 (coil) or DI:0 (discrete input) with zero-based numbers, or Modicon style 40101 (holding), 30101 (input), 00001 (coil), 10001 (discrete input), which are one-based.',
  fields: [
    { key: 'unitId', label: 'Unit / slave ID', type: 'number', default: 1, min: 0, max: 247, required: true, help: 'Usually 1 for a PLC, or the slave ID behind a gateway.' },
    { key: 'wordOrder', label: '32-bit word order', type: 'select', default: 'HIGH_LOW', required: true,
      options: [{ value: 'HIGH_LOW', label: 'High word first (ABCD)' }, { value: 'LOW_HIGH', label: 'Low word first (CDAB)' }],
      help: 'How the PLC stores 32-bit integers and floats across two registers.' },
    { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number', default: 3000, min: 500, max: 15000, required: true },
  ],
};

export function parseModbusAddress(raw: string): ParsedAddress {
  const a = String(raw || '').trim().toUpperCase();
  let m = /^(HR|IR|C|DI):(\d{1,5})$/.exec(a);
  if (m) {
    const offset = Number(m[2]);
    if (offset > 65535) throw new Error('Address must be between 0 and 65535');
    return { area: m[1] as ModbusArea, offset };
  }
  m = /^([0134])(\d{4,5})$/.exec(a);
  if (m) {
    const n = Number(m[2]);
    if (n < 1 || n > 65536) throw new Error('Modicon address out of range');
    const area = ({ '0': 'C', '1': 'DI', '3': 'IR', '4': 'HR' } as Record<string, ModbusArea>)[m[1]];
    return { area, offset: n - 1 };
  }
  throw new Error('Use HR:100, IR:100, C:0, DI:0 or Modicon style 40101');
}

export const regCount = (t: PlcDataType): number => (t === 'INT16' || t === 'UINT16' ? 1 : t === 'BOOL' ? 1 : 2);

export function validateModbusTag(address: string, dataType: PlcDataType): ParsedAddress {
  const p = parseModbusAddress(address);
  const bitArea = p.area === 'C' || p.area === 'DI';
  if (dataType === 'BOOL' && !bitArea) throw new Error('BOOL tags must use a coil (C) or discrete input (DI) address');
  if (dataType !== 'BOOL' && bitArea) throw new Error('Coils and discrete inputs can only hold BOOL values');
  if (!bitArea && p.offset + regCount(dataType) - 1 > 65535) throw new Error('Address range goes beyond 65535');
  return p;
}

export function decodeRegisters(type: PlcDataType, regs: number[], wordOrder: string): number {
  if (type === 'UINT16') return regs[0];
  if (type === 'INT16') return regs[0] > 32767 ? regs[0] - 65536 : regs[0];
  const [w0, w1] = wordOrder === 'LOW_HIGH' ? [regs[1], regs[0]] : [regs[0], regs[1]];
  const b = Buffer.alloc(4);
  b.writeUInt16BE(w0, 0); b.writeUInt16BE(w1, 2);
  return type === 'INT32' ? b.readInt32BE(0) : type === 'UINT32' ? b.readUInt32BE(0) : b.readFloatBE(0);
}

const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });

const GAP = 4;            // registers we are willing to read through to merge two tags into one request
const MAX_REGS = 100;     // per request (protocol maximum is 125)
const MAX_BITS = 1000;    // per request (protocol maximum is 2000)

interface Item { tag: PlcTagDef; area: ModbusArea; offset: number; len: number }

export class ModbusTcpDriver implements PlcDriver {
  readonly protocol = 'MODBUS_TCP';
  private clients = new Map<string, { client: ModbusRTU; key: string }>();

  private async open(conn: PlcConnectionDef, keep: boolean): Promise<ModbusRTU> {
    const unit = Number(conn.params?.unitId ?? 1);
    const key = `${conn.host}:${conn.port}:${unit}:${conn.timeoutMs}`;
    if (keep) {
      const e = this.clients.get(conn.id);
      if (e && e.key === key && e.client.isOpen) return e.client;
      if (e) await this.close(conn.id);
    }
    const client = new ModbusRTU();
    try {
      await withTimeout(client.connectTCP(conn.host, { port: conn.port }), conn.timeoutMs, 'Connecting');
    } catch (e) {
      try { client.close(() => undefined); } catch { /* ignore */ }
      throw e;
    }
    client.setID(unit);
    client.setTimeout(conn.timeoutMs);
    if (keep) this.clients.set(conn.id, { client, key });
    return client;
  }

  private async readBlock(client: ModbusRTU, area: ModbusArea, start: number, len: number): Promise<number[] | boolean[]> {
    switch (area) {
      case 'HR': return (await client.readHoldingRegisters(start, len)).data;
      case 'IR': return (await client.readInputRegisters(start, len)).data;
      case 'C': return (await client.readCoils(start, len)).data.slice(0, len);
      default: return (await client.readDiscreteInputs(start, len)).data.slice(0, len);
    }
  }

  async read(conn: PlcConnectionDef, tags: PlcTagDef[]): Promise<TagReading[]> {
    const wordOrder = String(conn.params?.wordOrder || 'HIGH_LOW');
    const out: TagReading[] = [];
    const items: Item[] = [];
    for (const t of tags) {
      try {
        const p = validateModbusTag(t.address, t.dataType);
        items.push({ tag: t, area: p.area, offset: p.offset, len: p.area === 'C' || p.area === 'DI' ? 1 : regCount(t.dataType) });
      } catch (e: any) {
        out.push({ tagId: t.id, value: null, quality: 'BAD', error: e.message });
      }
    }
    if (!items.length) return out;

    const client = await this.open(conn, true);
    // group per area into contiguous-ish blocks
    for (const area of ['HR', 'IR', 'C', 'DI'] as ModbusArea[]) {
      const list = items.filter((i) => i.area === area).sort((a, b) => a.offset - b.offset);
      const bit = area === 'C' || area === 'DI';
      const max = bit ? MAX_BITS : MAX_REGS;
      let i = 0;
      while (i < list.length) {
        const first = list[i];
        let end = first.offset + first.len;
        let j = i + 1;
        while (j < list.length && list[j].offset <= end + GAP && list[j].offset + list[j].len - first.offset <= max) {
          end = Math.max(end, list[j].offset + list[j].len);
          j++;
        }
        const group = list.slice(i, j);
        try {
          const data = await this.readBlock(client, area, first.offset, end - first.offset);
          for (const it of group) {
            const rel = it.offset - first.offset;
            if (bit) out.push({ tagId: it.tag.id, value: Boolean((data as boolean[])[rel]), quality: 'GOOD' });
            else out.push({ tagId: it.tag.id, value: decodeRegisters(it.tag.dataType, (data as number[]).slice(rel, rel + it.len), wordOrder), quality: 'GOOD' });
          }
        } catch (e: any) {
          if (e && e.modbusCode !== undefined) {
            // The device answered with a Modbus exception: the link is fine, these addresses are not.
            const msg = e.modbusCode === 2 ? 'Illegal data address (the PLC does not expose this address)' : `Modbus exception ${e.modbusCode}`;
            group.forEach((it) => out.push({ tagId: it.tag.id, value: null, quality: 'BAD', error: msg }));
          } else {
            await this.close(conn.id);
            throw e;   // network-level failure: let the engine mark the connection down
          }
        }
        i = j;
      }
    }
    return out;
  }

  async test(conn: PlcConnectionDef, tags: PlcTagDef[]): Promise<TestResult> {
    const steps: TestStep[] = [];
    const started = Date.now();
    let client: ModbusRTU | null = null;
    const fail = (message: string): TestResult => ({ success: false, latencyMs: Date.now() - started, steps, message });
    try {
      let t = Date.now();
      try {
        client = await this.open(conn, false);
        steps.push({ step: 'Network', ok: true, ms: Date.now() - t, message: `Connected to ${conn.host}:${conn.port}` });
      } catch (e: any) {
        steps.push({ step: 'Network', ok: false, ms: Date.now() - t, message: this.explain(e) });
        return fail(this.explain(e));
      }

      t = Date.now();
      try {
        await client.readHoldingRegisters(0, 1);
        steps.push({ step: 'Protocol handshake', ok: true, ms: Date.now() - t, message: 'Device answered the Modbus request' });
      } catch (e: any) {
        if (e && e.modbusCode !== undefined) {
          steps.push({ step: 'Protocol handshake', ok: true, ms: Date.now() - t, message: `Device answered (Modbus exception ${e.modbusCode} for address 0, which is normal)` });
        } else {
          steps.push({ step: 'Protocol handshake', ok: false, ms: Date.now() - t, message: this.explain(e) });
          return fail('The address answered the TCP connection but not as a Modbus device (check the unit ID and port).');
        }
      }

      if (tags.length) {
        t = Date.now();
        try {
          const reads = await this.read({ ...conn, id: `test-${conn.id}` }, [tags[0]]);
          await this.close(`test-${conn.id}`);
          const r = reads[0];
          steps.push({ step: 'Read one tag', ok: r.quality === 'GOOD', ms: Date.now() - t, message: r.quality === 'GOOD' ? `${tags[0].name} = ${String(r.value)}` : `${tags[0].name}: ${r.error}` });
          if (r.quality !== 'GOOD') return fail(`Connected, but the first tag could not be read: ${r.error}`);
        } catch (e: any) {
          await this.close(`test-${conn.id}`);
          steps.push({ step: 'Read one tag', ok: false, ms: Date.now() - t, message: this.explain(e) });
          return fail(this.explain(e));
        }
      } else {
        steps.push({ step: 'Read one tag', ok: true, ms: 0, message: 'No tags defined yet' });
      }
      return { success: true, latencyMs: Date.now() - started, steps, message: 'Connection verified' };
    } finally {
      if (client) { try { client.close(() => undefined); } catch { /* ignore */ } }
    }
  }

  private explain(e: any): string {
    const m = String(e?.message || e || 'Unknown error');
    if (/ECONNREFUSED/i.test(m)) return 'Connection refused: nothing is listening on that port (check IP, port and that Modbus TCP is enabled on the PLC).';
    if (/ETIMEDOUT|timed out|Timed out/i.test(m)) return 'Timed out: the host did not respond (check IP, network route/firewall and cabling).';
    if (/ENOTFOUND|EAI_AGAIN/i.test(m)) return 'Host name could not be resolved.';
    if (/EHOSTUNREACH|ENETUNREACH/i.test(m)) return 'Host unreachable from this server (no route to the plant network).';
    if (/ECONNRESET|EPIPE/i.test(m)) return 'The device closed the connection.';
    return m.length > 200 ? m.slice(0, 200) + '...' : m;
  }

  async close(connId: string): Promise<void> {
    const e = this.clients.get(connId);
    this.clients.delete(connId);
    if (e) { try { e.client.close(() => undefined); } catch { /* ignore */ } }
  }
}
