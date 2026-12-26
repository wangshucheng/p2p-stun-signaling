/**
 * Minimal CLI flag lookup supporting both `--name=value` and `--name value`.
 * Boolean flags (e.g. `--print`) are checked with `args.includes('--print')` by callers.
 * Returns `def` when the flag is absent or `--name` is immediately followed by another flag.
 */
export function getArg(args, name, def = null) {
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
      return def;
    }
  }
  return def;
}
