import { useState, useEffect, useCallback } from 'react';

// filename → Nexus source lookups shared by the link ("claim"), "open on Nexus"
// and rollback features: which local mods already have a Nexus receipt (and
// for which Nexus mod id), and which have an archived previous version to roll
// back to.
export function useNexusSources({ modules }) {
  // filename (`.disabled` stripped) → Nexus mod id
  const [linkedMap, setLinkedMap] = useState(() => new Map());
  const [rollbackMap, setRollbackMap] = useState(() => new Map());

  const refreshNexusSources = useCallback(async () => {
    if (!window.api?.nexus?.resolveProfileSources) return;
    try {
      const filenames = (modules || []).map(m => m.filename).filter(Boolean);
      const [sources, versions] = await Promise.all([
        filenames.length ? window.api.nexus.resolveProfileSources(filenames) : Promise.resolve([]),
        window.api.nexus.listModVersions ? window.api.nexus.listModVersions() : Promise.resolve({}),
      ]);
      // matchSourcesToMods returns filenames with `.disabled` stripped — card
      // lookups must strip the same way.
      const linked = new Map((sources || []).map(s => [s.filename, s.modId]));
      const byMod = versions || {};
      const rb = new Map();
      for (const s of (sources || [])) {
        const list = byMod[String(s.modId)];
        if (!Array.isArray(list)) continue;
        // A mod page can have several files installed: a row offers the
        // newest kept version that is its own file's (appliesTo, settled in
        // the main process), not the page's newest whichever file it is of.
        const own = list.find(v => !Array.isArray(v.appliesTo) || v.appliesTo.includes(s.filename));
        if (own) rb.set(s.filename, { modId: s.modId, ...own });
      }
      setLinkedMap(linked);
      setRollbackMap(rb);
    } catch { /* keep the last known lookups */ }
  }, [modules]);

  useEffect(() => { refreshNexusSources(); }, [refreshNexusSources]);

  return { linkedMap, rollbackMap, refreshNexusSources };
}
