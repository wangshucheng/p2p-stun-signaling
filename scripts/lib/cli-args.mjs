/**
 * Minimal CLI flag lookup supporting both `--name=value` and `--name value`.
 * Boolean flags (e.g. `--print`) are checked with `args.includes('--print')` by callers.
 * Returns `def` when the flag is absent. By default `--name` immediately followed by
 * another flag also returns `def` (boolean-flag boundary); pass `{ requireValue: true }`
 * for value flags so a bare `--expect` or `--expect --print` throws instead of being ignored.
 */
export function getArg(args, name, def = null, { requireValue = false } = {}) {
  const list = Array.isArray(args) ? args : [];
  const flag = `--${name}`;
  const prefix = `${flag}=`;
  for (let i = 0; i < list.length; i += 1) {
    const a = list[i];
    if (typeof a !== 'string') continue;
    if (a.startsWith(prefix)) return a.slice(prefix.length);
    if (a === flag) {
      const next = list[i + 1];
      if (typeof next === 'string' && !next.startsWith('--')) return next;
      if (requireValue) throw new Error(`missing value for ${flag}`);
      return def;
    }
  }
  return def;
}
