import { BadRequestException } from '@nestjs/common';

// Stable page keys, also used as frontend routes. Keep parity with pageRegistry.ts.
export const PAGE_KEYS = [
  '/dashboard', '/monitoring', '/schedule', '/operator', '/material-management', '/recipes',
  '/work-orders', '/quality', '/equipment', '/compliance', '/reports', '/validation', '/shadow-insight', '/inventory',
  '/trace/dashboard', '/trace/genealogy', '/trace/products', '/trace/batches', '/trace/trace', '/trace/events', '/trace/shipments', '/trace/recall',
  '/admin/material', '/admin/equipment', '/admin/types-uom', '/admin/users', '/admin/standards', '/admin/shifts', '/admin/opc-sync', '/admin/plc-connect', '/admin/api-docs',
  '/help/contact', '/help/track-trace', '/help/operations', '/help/quality-compliance', '/help/oee', '/help/monitoring', '/help/master-data',
] as const;

export function validatePageVisibility(dto: unknown): { pageKey: string; visible: boolean } {
  if (!dto || typeof dto !== 'object' || Array.isArray(dto)
    || Object.keys(dto).some(key => !['pageKey', 'visible'].includes(key))
    || !PAGE_KEYS.includes((dto as any).pageKey) || typeof (dto as any).visible !== 'boolean') {
    throw new BadRequestException('Supply a known pageKey and a boolean visible value');
  }
  return dto as { pageKey: string; visible: boolean };
}

export function visibilityMap(rows: { pageKey: string; visible: boolean }[]) {
  const result: Record<string, boolean> = Object.fromEntries(PAGE_KEYS.map(key => [key, true]));
  for (const row of rows) if (PAGE_KEYS.includes(row.pageKey as any)) result[row.pageKey] = row.visible;
  return result;
}
