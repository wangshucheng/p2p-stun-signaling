const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export function createLogger({ level = 'info', json = false } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const emit = (lvl, args) => {
    if (LEVELS[lvl] < threshold) return;
    const ts = new Date().toISOString();
    if (json) {
      const msg = args.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
      process.stdout.write(JSON.stringify({ ts, level: lvl, msg }) + '\n');
    } else {
      const out = lvl === 'error' || lvl === 'warn' ? console.error : console.log;
      out(`[${ts}] ${lvl.toUpperCase()}`, ...args);
    }
  };
  return {
    debugEnabled: threshold <= LEVELS.debug,
    debug: (...a) => emit('debug', a),
    info: (...a) => emit('info', a),
    warn: (...a) => emit('warn', a),
    error: (...a) => emit('error', a),
  };
}

export const silentLogger = createLogger({ level: 'silent' });