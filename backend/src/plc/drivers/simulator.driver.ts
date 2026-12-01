import { PlcConnectionDef, PlcDriver, PlcTagDef, SimConfig, TagReading, TestResult } from './driver';

/** Sensible default waveform when a simulated tag has no explicit settings. */
export function defaultSim(tag: Pick<PlcTagDef, 'dataType'>): SimConfig {
  if (tag.dataType === 'BOOL') return { waveform: 'TOGGLE', periodSec: 10 };
  return { waveform: 'SINE', min: 0, max: 100, periodSec: 60 };
}

/**
 * Testing-mode driver: generates repeatable values with no hardware and no network.
 * Used for protocol "SIMULATOR" and for any connection set to SIMULATION mode.
 */
export class SimulatorDriver implements PlcDriver {
  readonly protocol = 'SIMULATOR';
  private walk = new Map<string, number>();
  private started = new Map<string, number>();

  private valueFor(tag: PlcTagDef, nowMs: number): number | boolean {
    const cfg = { ...defaultSim(tag), ...(tag.simulator || {}) };
    const min = Number.isFinite(cfg.min) ? (cfg.min as number) : 0;
    const max = Number.isFinite(cfg.max) ? (cfg.max as number) : 100;
    const period = Math.max(1, Number(cfg.periodSec) || 60) * 1000;
    if (!this.started.has(tag.id)) this.started.set(tag.id, nowMs);
    const t = nowMs - (this.started.get(tag.id) as number);
    const span = max - min;
    let v: number;
    switch (cfg.waveform) {
      case 'CONSTANT': v = Number.isFinite(cfg.initial) ? (cfg.initial as number) : min; break;
      case 'SINE': v = min + (span / 2) * (1 + Math.sin((2 * Math.PI * t) / period)); break;
      case 'RAMP': v = min + span * ((t % period) / period); break;
      case 'COUNTER': v = min + Math.floor(t / period) ; if (span > 0) v = min + ((v - min) % (span + 1)); break;
      case 'TOGGLE': return Math.floor(t / period) % 2 === 0;
      case 'RANDOM_WALK': {
        const prev = this.walk.has(tag.id) ? (this.walk.get(tag.id) as number) : (min + max) / 2;
        const step = (Math.random() - 0.5) * span * 0.05;
        v = Math.min(max, Math.max(min, prev + step));
        this.walk.set(tag.id, v);
        break;
      }
      default: v = min;
    }
    if (tag.dataType === 'BOOL') return v >= (min + max) / 2;
    if (tag.dataType !== 'FLOAT32') v = Math.round(v);
    else v = Math.round(v * 100) / 100;
    return v;
  }

  async test(_conn: PlcConnectionDef, tags: PlcTagDef[]): Promise<TestResult> {
    const t0 = Date.now();
    const sample = tags[0] ? await this.read(_conn, [tags[0]]) : [];
    return {
      success: true, latencyMs: 0, message: 'Simulation is always available; no network is used.',
      steps: [
        { step: 'Network', ok: true, ms: 0, message: 'Not used in simulation mode' },
        { step: 'Protocol handshake', ok: true, ms: 0, message: 'Simulator ready' },
        { step: 'Read one tag', ok: true, ms: Date.now() - t0, message: sample[0] ? `${tags[0].name} = ${String(sample[0].value)}` : 'No tags defined yet' },
      ],
    };
  }

  /** Returns RAW values (before scaling) so the engine applies scaling the same way for every driver. */
  async read(_conn: PlcConnectionDef, tags: PlcTagDef[]): Promise<TagReading[]> {
    const now = Date.now();
    return tags.map((t) => {
      const eng = this.valueFor(t, now);
      if (typeof eng === 'boolean') return { tagId: t.id, value: eng, quality: 'GOOD' as const };
      // simulator waveforms are expressed in engineering units; convert back to raw so scale/offset round-trips
      const raw = t.scale ? (eng - t.offset) / t.scale : eng;
      return { tagId: t.id, value: raw, quality: 'GOOD' as const };
    });
  }

  async close(connId: string): Promise<void> {
    for (const k of [...this.walk.keys()]) if (k.startsWith(connId)) this.walk.delete(k);
  }
}
