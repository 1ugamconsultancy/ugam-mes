import { BadRequestException } from '@nestjs/common';
import { PlcDataType, PLC_DATA_TYPES, ProtocolDescriptor, SimConfig, WAVEFORMS } from './drivers/driver';
import { MODBUS_DESCRIPTOR, validateModbusTag } from './drivers/modbus-tcp.driver';

export const SIMULATOR_DESCRIPTOR: ProtocolDescriptor = {
  protocol: 'SIMULATOR', label: 'Simulator (testing)', defaultPort: null, needsNetwork: false,
  description: 'Generates test values without any hardware or network. Always available, including on the cloud site. Data is marked as simulated and never used for production records.',
  addressHelp: 'No address is needed. Pick a waveform for each tag.',
  fields: [],
};

export const PROTOCOLS: ProtocolDescriptor[] = [SIMULATOR_DESCRIPTOR, MODBUS_DESCRIPTOR];
export const MES_PARAMETERS = ['RUN_STATE', 'GOOD_COUNT', 'SCRAP_COUNT', 'CYCLE_COMPLETE', 'ALARM', 'TEMPERATURE', 'PRESSURE', 'SPEED', 'CUSTOM'] as const;

export const LIMITS = { connectionsPerPlant: 20, tagsPerPlant: 500, tagsPerConnection: 200, minScanMs: 500, maxScanMs: 60000 };

export const descriptorFor = (protocol: string) => PROTOCOLS.find((p) => p.protocol === protocol);

/** Validates and normalizes protocol parameters. */
export function normalizeParams(protocol: string, raw: any): Record<string, any> {
  const p = raw && typeof raw === 'object' ? raw : {};
  if (protocol === 'MODBUS_TCP') {
    const unitId = p.unitId === undefined || p.unitId === '' ? 1 : Number(p.unitId);
    if (!Number.isInteger(unitId) || unitId < 0 || unitId > 247) throw new BadRequestException('Unit ID must be a whole number between 0 and 247');
    const wordOrder = p.wordOrder || 'HIGH_LOW';
    if (!['HIGH_LOW', 'LOW_HIGH'].includes(wordOrder)) throw new BadRequestException('Invalid 32-bit word order');
    const timeoutMs = p.timeoutMs === undefined || p.timeoutMs === '' ? 3000 : Number(p.timeoutMs);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 15000) throw new BadRequestException('Timeout must be between 500 and 15000 ms');
    return { unitId, wordOrder, timeoutMs };
  }
  return {};
}

/** Validates a tag address for the connection's protocol. Throws BadRequestException with a readable message. */
export function validateTagAddress(protocol: string, address: string, dataType: PlcDataType) {
  if (!PLC_DATA_TYPES.includes(dataType)) throw new BadRequestException(`Data type must be one of ${PLC_DATA_TYPES.join(', ')}`);
  if (protocol === 'MODBUS_TCP') {
    try { validateModbusTag(address, dataType); } catch (e: any) { throw new BadRequestException(`Address: ${e.message}`); }
  }
}

export function normalizeSim(raw: any): SimConfig | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'object') throw new BadRequestException('Invalid simulator settings');
  if (!WAVEFORMS.includes(raw.waveform)) throw new BadRequestException(`Waveform must be one of ${WAVEFORMS.join(', ')}`);
  const num = (v: any, name: string) => {
    if (v === undefined || v === null || v === '') return undefined;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new BadRequestException(`${name} must be a number`);
    return n;
  };
  const min = num(raw.min, 'Minimum'), max = num(raw.max, 'Maximum'), periodSec = num(raw.periodSec, 'Period'), initial = num(raw.initial, 'Initial value');
  if (min !== undefined && max !== undefined && max <= min) throw new BadRequestException('Simulator maximum must be above the minimum');
  if (periodSec !== undefined && (periodSec < 1 || periodSec > 86400)) throw new BadRequestException('Simulator period must be between 1 and 86400 seconds');
  return { waveform: raw.waveform, min, max, periodSec, initial };
}
