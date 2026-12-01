import { Injectable, BadRequestException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { randomUUID } from 'crypto';
import { currentAccess, currentPlant } from '../auth/access-context';
import { DEFAULT_SHIFTS, Shift, validateShifts } from './shift.util';

@Injectable()
export class ShiftsService {
  constructor(private db: DataSource) {}

  /** Effective shifts for a plant: stored rows, or the default 3 x 8 h pattern when none are stored yet. */
  async forPlant(plantId: string): Promise<{ shifts: Shift[]; isDefault: boolean }> {
    const rows = await this.db.query(
      "SELECT id, name, to_char(start_time,'HH24:MI') AS start_time, to_char(end_time,'HH24:MI') AS end_time, is_active, sort_order FROM plant_shifts WHERE plant_id=$1 ORDER BY sort_order, name",
      [plantId],
    );
    if (!rows.length) return { shifts: DEFAULT_SHIFTS.map((s) => ({ ...s })), isDefault: true };
    return {
      isDefault: false,
      shifts: rows.map((r: any) => ({ id: r.id, name: r.name, startTime: r.start_time, endTime: r.end_time, isActive: r.is_active, sortOrder: r.sort_order })),
    };
  }

  async get() {
    const plantId = currentPlant();
    const [plant] = await this.db.query('SELECT name, timezone FROM plants WHERE id=$1', [plantId]);
    const { shifts, isDefault } = await this.forPlant(plantId);
    return { plantName: plant?.name, timezone: plant?.timezone || 'UTC', isDefault, shifts };
  }

  async save(input: any) {
    const plantId = currentPlant();
    let shifts: Shift[];
    try { shifts = validateShifts(input?.shifts); } catch (e: any) { throw new BadRequestException(e.message); }
    const before = await this.forPlant(plantId);
    await this.db.transaction(async (m) => {
      await m.query('DELETE FROM plant_shifts WHERE plant_id=$1', [plantId]);
      for (const s of shifts) {
        await m.query(
          'INSERT INTO plant_shifts(id, plant_id, name, start_time, end_time, is_active, sort_order, updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,now())',
          [randomUUID(), plantId, s.name, s.startTime, s.endTime, s.isActive, s.sortOrder],
        );
      }
      const actor = currentAccess();
      await m.query(
        'INSERT INTO audit_trail(id, user_id, username, action, old_value, new_value, reason, timestamp, plant_id) VALUES($1,$2,$3,$4,$5,$6,$7,now(),$8)',
        [randomUUID(), actor.sub, actor.username, 'PLANT_SHIFTS_UPDATED', JSON.stringify(before.shifts), JSON.stringify(shifts), 'Shift pattern changed in Administration', plantId],
      );
    });
    return this.get();
  }
}
