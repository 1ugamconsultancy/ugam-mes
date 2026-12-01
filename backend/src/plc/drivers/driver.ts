export type PlcDataType = 'BOOL' | 'INT16' | 'UINT16' | 'INT32' | 'UINT32' | 'FLOAT32';
export const PLC_DATA_TYPES: PlcDataType[] = ['BOOL', 'INT16', 'UINT16', 'INT32', 'UINT32', 'FLOAT32'];
export type Waveform = 'CONSTANT' | 'SINE' | 'RAMP' | 'RANDOM_WALK' | 'COUNTER' | 'TOGGLE';
export const WAVEFORMS: Waveform[] = ['CONSTANT', 'SINE', 'RAMP', 'RANDOM_WALK', 'COUNTER', 'TOGGLE'];

export interface SimConfig { waveform: Waveform; min?: number; max?: number; periodSec?: number; initial?: number }

export interface PlcTagDef {
  id: string;
  name: string;
  address: string;        // protocol specific, e.g. "HR:100" or "40101" for Modbus
  dataType: PlcDataType;
  scale: number;          // engineering value = raw * scale + offset
  offset: number;
  simulator?: SimConfig;  // used only when the connection runs in SIMULATION mode
}

export interface PlcConnectionDef {
  id: string;
  protocol: string;
  host: string;
  port: number;
  params: Record<string, any>;
  timeoutMs: number;
}

export interface TagReading {
  tagId: string;
  value: number | boolean | null;
  quality: 'GOOD' | 'BAD';
  error?: string;
}

export interface TestStep { step: string; ok: boolean; ms: number; message: string }
export interface TestResult { success: boolean; latencyMs: number; steps: TestStep[]; message: string }

/** A protocol driver. Every protocol looks the same to the rest of the system. */
export interface PlcDriver {
  readonly protocol: string;
  /** Step-by-step diagnostic: reachable, handshake, read one tag. Never throws. */
  test(conn: PlcConnectionDef, tags: PlcTagDef[]): Promise<TestResult>;
  /** Reads all tags; failures are reported per tag, a connection failure throws. */
  read(conn: PlcConnectionDef, tags: PlcTagDef[]): Promise<TagReading[]>;
  /** Releases any held network resources for the connection. */
  close(connId: string): Promise<void>;
}

export interface ProtocolField {
  key: string; label: string; type: 'text' | 'number' | 'select' | 'checkbox';
  required?: boolean; default?: any; options?: { value: string; label: string }[]; help?: string; min?: number; max?: number;
}
export interface ProtocolDescriptor {
  protocol: string; label: string; description: string; defaultPort: number | null; needsNetwork: boolean;
  fields: ProtocolField[]; addressHelp: string;
}
