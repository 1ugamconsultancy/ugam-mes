import React, { createContext, useContext, useEffect, useState } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { EyeOff, RefreshCw } from 'lucide-react';
import { useShopfloorStore } from './shopfloorStore';
import { getApiUrl } from '../config';
import { canOpenPage, firstAvailablePage, normalizePagePath, PAGES, PageVisibility, parseVisibility } from '../utils/pageRegistry';

const VisibilityContext = createContext<{ canOpen: (path: string) => boolean; pages: PageVisibility; ready: boolean; error: string; retry: () => void }>({ canOpen: (_path: string) => false, pages: {},
  ready: false, error: '', retry: () => {} });
export const usePageVisibility = () => useContext(VisibilityContext);

export function PageVisibilityProvider({ children }: { children: React.ReactNode }) {
  const { token, user } = useShopfloorStore();
  const location = useLocation();
  const [revision, setRevision] = useState(0);
  const identity = JSON.stringify([token, user?.plantId, user?.role, location.key]);
  const [result, setResult] = useState({ identity: '', pages: {} as PageVisibility, error: '' });
  const bypass = user?.role === 'SUPER_ADMIN';
  useEffect(() => {
    const refresh = () => setRevision(value => value + 1);
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);
  useEffect(() => {
    if (bypass || !token) return;
    const controller = new AbortController();
    (async () => {
      try {
        const response = await fetch(getApiUrl('/enterprise/page-visibility'), {
          headers: { Authorization: `Bearer ${token}` }, signal: controller.signal, cache: 'no-store',
        });
        if (!response.ok) throw new Error('Unable to load page settings. Please retry.');
        const pages = parseVisibility(await response.json(), user?.plantId || '');
        if (!controller.signal.aborted) setResult({ identity, pages, error: '' });
      } catch (error) {
        if (!controller.signal.aborted) setResult({ identity, pages: {}, error: 'Unable to load page settings. Please retry.' });
      }
    })();
    return () => controller.abort();
  }, [identity, bypass, token, user?.plantId, revision]);
  const ready = bypass || (result.identity === identity && !result.error);
  const error = result.identity === identity ? result.error : '';
  return <VisibilityContext.Provider value={{ ready, error, pages: ready ? result.pages : {},
    canOpen: path => bypass || (ready && canOpenPage(path, user?.role, result.pages)),
    retry: () => { setResult({ identity: '', pages: {}, error: '' }); setRevision(value => value + 1); } }}>{children}</VisibilityContext.Provider>;
}

export function PageVisibilityGate({ children }: { children: React.ReactNode }) {
  const { ready, error, retry, pages, canOpen } = usePageVisibility();
  const user = useShopfloorStore(state => state.user);
  const location = useLocation();
  if (user?.role === 'SUPER_ADMIN') return <>{children}</>;
  if (!ready) return <div className="p-8 rounded-xl border border-slate-200 dark:border-[#1F3A5C] bg-white dark:bg-[#142A45] text-center" role="status">
    <p className="text-sm text-slate-600 dark:text-slate-300">{error || 'Loading page settings…'}</p>
    {error && <button onClick={retry} className="mt-4 inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#174A7C] text-white text-sm font-semibold"><RefreshCw size={16} />Retry</button>}
  </div>;
  const path = normalizePagePath(location.pathname);
  // Tab components consume case-sensitive URL parameters. Canonicalize before
  // mounting them so a mixed-case URL cannot fall back to a different tab.
  if (path !== location.pathname) return <Navigate to={`${path}${location.search}${location.hash}`} replace />;
  const fallback = firstAvailablePage(user?.role, pages);
  const group = ['/admin', '/help', '/trace'].includes(path) ? `${path}/` : '';
  if (group || !PAGES.some(page => page.key === path)) {
    const target = (group && firstAvailablePage(user?.role, pages, group)) || fallback;
    if (target) return <Navigate to={target} replace />;
  } else if (canOpen(path)) return <>{children}</>;
  return <div className="p-8 rounded-xl border border-slate-200 dark:border-[#1F3A5C] bg-white dark:bg-[#142A45] text-center">
    <EyeOff className="mx-auto mb-3 text-slate-400" size={28} />
    <h2 className="text-lg font-bold text-slate-900 dark:text-white">{fallback ? 'Page unavailable for your plant' : 'No pages available for your plant'}</h2>
    <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">Contact your superadmin to update page availability.</p>
    {fallback && <Link to={fallback} className="mt-4 inline-block px-4 py-2 rounded-lg bg-[#174A7C] text-white text-sm font-semibold">Go to an available page</Link>}
  </div>;
}
