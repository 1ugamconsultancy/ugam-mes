export interface PageDefinition { key: string; label: string; group: string }
export const PAGES: PageDefinition[] = [
  { key: '/dashboard', label: 'Executive Dashboard', group: 'Operations' },
  { key: '/monitoring', label: 'Production Monitor', group: 'Operations' },
  { key: '/schedule', label: 'Gantt Schedule', group: 'Operations' },
  { key: '/operator', label: 'Operator Station', group: 'Operations' },
  { key: '/material-management', label: 'Material Management', group: 'Materials & Recipes' },
  { key: '/recipes', label: 'Recipes & BOM', group: 'Materials & Recipes' },
  { key: '/inventory', label: 'Inventory', group: 'Materials & Recipes' },
  { key: '/work-orders', label: 'Batch Records', group: 'Quality & Compliance' },
  { key: '/quality', label: 'Quality & SPC', group: 'Quality & Compliance' },
  { key: '/equipment', label: 'Equipment & Calibrations', group: 'Quality & Compliance' },
  { key: '/compliance', label: 'Compliance & Audits', group: 'Quality & Compliance' },
  { key: '/reports', label: 'Reports', group: 'Quality & Compliance' },
  { key: '/validation', label: 'Validation Hub', group: 'Quality & Compliance' },
  { key: '/shadow-insight', label: 'Shadow Insight', group: 'Quality & Compliance' },
  { key: '/trace/dashboard', label: 'Trace Dashboard', group: 'Track & Trace' },
  { key: '/trace/genealogy', label: 'Product Genealogy', group: 'Track & Trace' },
  { key: '/trace/products', label: 'Product Registry', group: 'Track & Trace' },
  { key: '/trace/batches', label: 'Batch Campaigns', group: 'Track & Trace' },
  { key: '/trace/trace', label: 'Genealogy Trace', group: 'Track & Trace' },
  { key: '/trace/events', label: 'Milestone Events', group: 'Track & Trace' },
  { key: '/trace/shipments', label: 'Shipments Ledger', group: 'Track & Trace' },
  { key: '/trace/recall', label: 'Recall Simulator', group: 'Track & Trace' },
  { key: '/admin/material', label: 'Material Master', group: 'Administration' },
  { key: '/admin/equipment', label: 'Equipment Assets', group: 'Administration' },
  { key: '/admin/types-uom', label: 'Material Types & UOM', group: 'Administration' },
  { key: '/admin/users', label: 'Users & Roles', group: 'Administration' },
  { key: '/admin/standards', label: 'Standards & Serialization', group: 'Administration' },
  { key: '/admin/shifts', label: 'Shift Settings', group: 'Administration' },
  { key: '/admin/opc-sync', label: 'OPC Kepware Sync', group: 'Administration' },
  { key: '/admin/plc-connect', label: 'PLC Connect', group: 'Administration' },
  { key: '/admin/api-docs', label: 'API Integration Guide', group: 'Administration' },
  { key: '/help/contact', label: 'Contact Us & Support', group: 'Support' },
  { key: '/help/track-trace', label: 'Track & Trace Guide', group: 'Support' },
  { key: '/help/operations', label: 'Shopfloor Operations', group: 'Support' },
  { key: '/help/quality-compliance', label: 'Batch Records & Quality', group: 'Support' },
  { key: '/help/oee', label: 'OEE Calculations', group: 'Support' },
  { key: '/help/monitoring', label: 'Machine Statuses', group: 'Support' },
  { key: '/help/master-data', label: 'Master Data Setup', group: 'Support' },
];

export type PageVisibility = Record<string, boolean>;
export function normalizePagePath(path: string) {
  return path.split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase() || '/';
}
export function canOpenPage(path: string, role: string | undefined, pages: PageVisibility) {
  const key = normalizePagePath(path);
  if (role === 'SUPER_ADMIN') return true;
  if (!PAGES.some(page => page.key === key)) return false;
  if (key.startsWith('/admin/') && role !== 'ADMIN') return false;
  if (key === '/reports' && role === 'OPERATOR') return false;
  return pages[key] === true;
}
export function firstAvailablePage(role: string | undefined, pages: PageVisibility, prefix = '') {
  const preferred = role === 'OPERATOR' ? '/operator' : '/dashboard';
  const candidates = [preferred, ...PAGES.map(page => page.key)];
  return candidates.find(key => key.startsWith(prefix) && canOpenPage(key, role, pages));
}

export function parseVisibility(data: unknown, plantId: string): PageVisibility {
  const value = data as { plantId?: string; pages?: PageVisibility } | null;
  if (value?.plantId !== plantId || !value.pages || PAGES.some(page => typeof value.pages?.[page.key] !== 'boolean')) {
    throw new Error('Unable to load page settings. Please retry.');
  }
  return value.pages;
}
