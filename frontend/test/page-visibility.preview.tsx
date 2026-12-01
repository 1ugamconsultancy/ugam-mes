// Manual browser fixture. Simulated APIs only; excluded from the production entrypoint.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import PlantPageVisibility from '../src/components/PlantPageVisibility';
import { PageVisibilityGate, PageVisibilityProvider, usePageVisibility } from '../src/context/PageVisibility';
import { useShopfloorStore } from '../src/context/shopfloorStore';
import { PAGES } from '../src/utils/pageRegistry';
import '../src/styles/index.css';

const plants = [{ id: 'plant-a', name: 'Automotive Assembly', code: 'AUTO' }, { id: 'plant-b', name: 'Food Processing', code: 'FOOD' }];
const defaults = () => Object.fromEntries(PAGES.map(page => [page.key, true]));
const saved = JSON.parse(localStorage.getItem('visibility-preview-settings') || '{}');
const settings = { 'plant-a': defaults(), 'plant-b': defaults(), ...saved };
let failRead = false, failSave = false;
window.fetch = async (input, init) => {
  await new Promise(resolve => setTimeout(resolve, 150));
  if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const match = String(input).match(/\/plants\/([^/]+)\/page-visibility/);
  const id = match?.[1] || useShopfloorStore.getState().user?.plantId || 'plant-a';
  if (init?.method === 'PATCH') {
    if (failSave) return Response.json({ message: 'Simulated save failure' }, { status: 500 });
    const dto = JSON.parse(String(init.body)); settings[id][dto.pageKey] = dto.visible;
    localStorage.setItem('visibility-preview-settings', JSON.stringify(settings));
  } else if (failRead) return Response.json({}, { status: 503 });
  return Response.json({ plantId: id, pages: settings[id] });
};
const setUser = (role: 'SUPER_ADMIN' | 'ADMIN', plantId = 'plant-a') => useShopfloorStore.setState({ token: 'fixture-token', user: { id: 'fixture', username: 'fixture', name: 'Preview User', role, plantId } });
setUser('SUPER_ADMIN');
function Fixture() {
  const navigate = useNavigate();
  const user = useShopfloorStore(state => state.user);
  const [dark, setDark] = useState(false);
  return <div style={{ background: 'var(--bg-primary)' }} className="min-h-screen p-4 sm:p-8 text-slate-900 dark:text-white">
    <div className="mx-auto max-w-5xl space-y-4">
      <header className="p-4 bg-white dark:bg-[#142A45] border border-slate-200 dark:border-[#1F3A5C] rounded-xl space-y-3">
        <h1 className="text-xl font-bold">Page Visibility — Local Test Fixture</h1><p className="text-sm text-slate-500">Simulated APIs • no production data</p>
        <div className="flex flex-wrap gap-3 text-sm">
          <button onClick={() => { setUser('SUPER_ADMIN'); navigate('/super-admin'); }}>Superadmin</button>
          {plants.map(plant => <button key={plant.id} onClick={() => { setUser('ADMIN', plant.id); navigate('/'); }}>{plant.code} user</button>)}
          <button onClick={() => navigate('/dashboard')}>Direct dashboard URL</button>
          <button onClick={() => navigate('/trace')}>Trace default</button>
          <button onClick={() => { document.documentElement.classList.toggle('dark', !dark); document.body.setAttribute('data-theme', dark ? 'light' : 'dark'); setDark(!dark); }}>Toggle dark theme</button>
          <button onClick={() => window.dispatchEvent(new Event('focus'))}>Refresh on focus</button>
          <button onClick={() => navigate('/HELP/OEE/')}>Mixed-case help URL</button>
          <label><input type="checkbox" onChange={e => { failRead = e.target.checked; }} /> Fail reads</label>
          <label><input type="checkbox" onChange={e => { failSave = e.target.checked; }} /> Fail saves</label>
          <button onClick={() => { Object.keys(settings).forEach(id => { settings[id] = Object.fromEntries(PAGES.map(page => [page.key, false])); }); navigate('/'); }}>Hide all fixture pages</button>
          <button onClick={() => { Object.keys(settings).forEach(id => { settings[id] = defaults(); }); localStorage.removeItem('visibility-preview-settings'); navigate('/'); }}>Reset fixture</button>
        </div>
      </header>
      <PageVisibilityProvider>{user?.role === 'SUPER_ADMIN' ? <PlantPageVisibility plants={plants} /> : <>
        <FixtureNavigation /><PageVisibilityGate><FixturePage /></PageVisibilityGate>
        <button onClick={() => setUser('SUPER_ADMIN')}>Logout fixture user</button>
      </>}</PageVisibilityProvider>
    </div>
  </div>;
}
function FixtureNavigation() {
  const { canOpen } = usePageVisibility(); const navigate = useNavigate();
  return <nav aria-label="Plant pages" className="flex flex-wrap gap-3">{PAGES.filter(page => canOpen(page.key)).map(page => <button key={page.key} onClick={() => navigate(page.key)}>{page.label}</button>)}</nav>;
}
function FixturePage() { const { pathname } = useLocation(); return <div className="p-6 bg-white dark:bg-[#142A45] rounded-xl">Open page: {pathname}<input aria-label="Unsaved field" className="border ml-3 text-black" /></div>; }
createRoot(document.getElementById('root')!).render(<MemoryRouter initialEntries={['/super-admin']}><Fixture /></MemoryRouter>);
