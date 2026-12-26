/**
 * Pure URL/storage gate for default chain-native party mode (no chain module imports).
 * Shared by main `shouldUseChainParty` and home/lobby pre-import guards so the rule has
 * a single source of truth without pulling chain code into `?chain=0` / `?chain=1` pages.
 *
 * @param {{ search?: string, storage?: Storage | null }} [opts]
 * @returns {boolean}
 */
export function chainPartyDefaultEnabled({ search, storage } = {}) {
  let s = search;
  if (s === undefined) {
    try {
      s = typeof location !== 'undefined' && location ? String(location.search || '') : '';
    } catch {
      s = '';
    }
  }
  let st = storage;
  if (st === undefined) {
    try {
      st = typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
      return true;
    }
  }
  try {
    const params = new URLSearchParams(String(s || ''));
    if (params.get('chain') === '1') return false;
    if (params.get('chain') === '0') return false;
    if (st && typeof st.getItem === 'function' && st.getItem('pummel_chain_disabled') === '1') return false;
  } catch {
    return true;
  }
  return true;
}
