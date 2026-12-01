export interface Shift {
  id?: string;
  name: string;
  startTime: string; // HH:MM
  endTime: string;   // HH:MM (<= start means it ends the next day)
  isActive: boolean;
  sortOrder: number;
}

export const DEFAULT_SHIFTS: Shift[] = [
  { name: 'Shift A', startTime: '06:00', endTime: '14:00', isActive: true, sortOrder: 1 },
  { name: 'Shift B', startTime: '14:00', endTime: '22:00', isActive: true, sortOrder: 2 },
  { name: 'Shift C', startTime: '22:00', endTime: '06:00', isActive: true, sortOrder: 3 },
];

export type Iv = [number, number];

export const toMin = (t: string): number => {
  const [h, m] = String(t).slice(0, 5).split(':').map(Number);
  return h * 60 + m;
};
export const shiftDurationMin = (s: Pick<Shift, 'startTime' | 'endTime'>): number => {
  const a = toMin(s.startTime), b = toMin(s.endTime);
  return b > a ? b - a : 1440 - a + b;
};

export function validateShifts(input: any): Shift[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 6) throw new Error('Define between 1 and 6 shifts');
  const names = new Set<string>();
  const out: Shift[] = [];
  input.forEach((s: any, i: number) => {
    const name = typeof s?.name === 'string' ? s.name.trim() : '';
    if (!name || name.length > 50) throw new Error(`Shift ${i + 1}: a name of up to 50 characters is required`);
    if (names.has(name.toLowerCase())) throw new Error(`Duplicate shift name "${name}"`);
    names.add(name.toLowerCase());
    const re = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (!re.test(String(s?.startTime)) || !re.test(String(s?.endTime))) throw new Error(`Shift "${name}": times must be HH:MM (24-hour)`);
    if (s.startTime === s.endTime) throw new Error(`Shift "${name}": start and end cannot be the same`);
    out.push({ name, startTime: s.startTime, endTime: s.endTime, isActive: s.isActive !== false, sortOrder: i + 1 });
  });
  if (!out.some((s) => s.isActive)) throw new Error('At least one shift must be active');
  // active shifts must not overlap (check on a 24h minute map)
  const used = new Array(1440).fill('');
  for (const s of out.filter((x) => x.isActive)) {
    const a = toMin(s.startTime), len = shiftDurationMin(s);
    for (let k = 0; k < len; k++) {
      const idx = (a + k) % 1440;
      if (used[idx]) throw new Error(`Shifts "${used[idx]}" and "${s.name}" overlap`);
      used[idx] = s.name;
    }
  }
  return out;
}

// ---------- time zone helpers (no external libraries) ----------
export function partsOf(date: Date, tz: string) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const o: any = {};
  f.formatToParts(date).forEach((p) => { if (p.type !== 'literal') o[p.type] = parseInt(p.value, 10); });
  return { y: o.year as number, m: o.month as number, d: o.day as number, h: (o.hour as number) % 24, mi: o.minute as number, s: o.second as number };
}
const tzOffsetMs = (utcMs: number, tz: string) => {
  const p = partsOf(new Date(utcMs), tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - utcMs;
};
export function zonedToUtc(y: number, m: number, d: number, h: number, mi: number, tz: string): number {
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const first = guess - tzOffsetMs(guess, tz);
  return guess - tzOffsetMs(first, tz);
}
export const ymd = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
export function addDays(dateStr: string, n: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}
export function dayBoundsUtc(fromDate: string, toDate: string, tz: string): { startMs: number; endMs: number } {
  const [fy, fm, fd] = fromDate.split('-').map(Number);
  const next = addDays(toDate, 1).split('-').map(Number);
  return { startMs: zonedToUtc(fy, fm, fd, 0, 0, tz), endMs: zonedToUtc(next[0], next[1], next[2], 0, 0, tz) };
}
export function eachDate(fromDate: string, toDate: string): string[] {
  const out: string[] = [];
  for (let d = fromDate; d <= toDate; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Which shift a timestamp falls into, and the (local) date that shift started on. */
export function shiftOf(date: Date, tz: string, shifts: Shift[]): { name: string; shiftDate: string } {
  const p = partsOf(date, tz);
  const minute = p.h * 60 + p.mi;
  const today = ymd(p.y, p.m, p.d);
  for (const s of shifts.filter((x) => x.isActive)) {
    const a = toMin(s.startTime), b = toMin(s.endTime);
    if (b > a) { if (minute >= a && minute < b) return { name: s.name, shiftDate: today }; }
    else {
      if (minute >= a) return { name: s.name, shiftDate: today };
      if (minute < b) return { name: s.name, shiftDate: addDays(today, -1) };
    }
  }
  return { name: 'Outside shift hours', shiftDate: today };
}

/** All active shift windows (UTC ms) over a range of local dates. */
export function shiftWindows(fromDate: string, toDate: string, tz: string, shifts: Shift[]): Iv[] {
  const out: Iv[] = [];
  for (const day of eachDate(fromDate, toDate)) {
    const [y, m, d] = day.split('-').map(Number);
    for (const s of shifts.filter((x) => x.isActive)) {
      const [sh, sm] = s.startTime.split(':').map(Number);
      const start = zonedToUtc(y, m, d, sh, sm, tz);
      out.push([start, start + shiftDurationMin(s) * 60000]);
    }
  }
  return mergeIv(out);
}

// ---------- interval arithmetic ----------
export const mergeIv = (ivs: Iv[]): Iv[] => {
  const s = ivs.filter((i) => i[1] > i[0]).map((i) => [i[0], i[1]] as Iv).sort((a, b) => a[0] - b[0]);
  const out: Iv[] = [];
  for (const iv of s) {
    const last = out[out.length - 1];
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
    else out.push(iv);
  }
  return out;
};
export const intersectIv = (a: Iv[], b: Iv[]): Iv[] => {
  const out: Iv[] = [];
  for (const x of a) for (const y of b) {
    const s = Math.max(x[0], y[0]), e = Math.min(x[1], y[1]);
    if (e > s) out.push([s, e]);
  }
  return mergeIv(out);
};
export const subtractIv = (a: Iv[], b: Iv[]): Iv[] => {
  let res = a.map((x) => [x[0], x[1]] as Iv);
  for (const cut of b) {
    const next: Iv[] = [];
    for (const iv of res) {
      if (cut[1] <= iv[0] || cut[0] >= iv[1]) { next.push(iv); continue; }
      if (cut[0] > iv[0]) next.push([iv[0], cut[0]]);
      if (cut[1] < iv[1]) next.push([cut[1], iv[1]]);
    }
    res = next;
  }
  return res;
};
export const totalIv = (ivs: Iv[]) => ivs.reduce((n, i) => n + (i[1] - i[0]), 0);
