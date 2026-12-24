/**
 * Canonical client-key normalization for rate limiting and bans.
 *
 * A single IPv6 customer line is normally delegated a whole /64 (2^64 addresses), so keying
 * buckets on the raw IPv6 address lets an attacker rotate addresses inside its own prefix and
 * get a fresh bucket for every request. We therefore aggregate IPv6 to its /64 network, and
 * fold IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`) back to plain IPv4 so dual-stack sockets
 * and `X-Forwarded-For` spellings of the same client share one key.
 */

function parseIpv4(input) {
  const parts = String(input).split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/** Expand an IPv6 literal (with optional embedded IPv4 tail) into 8 numeric hextets, or null. */
function parseIpv6(input) {
  let s = String(input).toLowerCase();
  let ipv4Tail = null;
  const lastColon = s.lastIndexOf(':');
  if (lastColon >= 0 && s.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4(s.slice(lastColon + 1));
    if (!v4) return null;
    ipv4Tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    s = s.slice(0, lastColon);
  }
  const parseSide = (part) => {
    if (part === '') return [];
    const groups = [];
    for (const piece of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
      groups.push(parseInt(piece, 16));
    }
    return groups;
  };
  const halves = s.split('::');
  if (halves.length > 2) return null;
  let groups;
  if (halves.length === 2) {
    const head = parseSide(halves[0]);
    const tail = parseSide(halves[1]);
    if (!head || !tail) return null;
    const fill = 8 - head.length - tail.length - (ipv4Tail ? 2 : 0);
    if (fill < 1) return null;
    groups = [...head, ...new Array(fill).fill(0), ...tail];
  } else {
    groups = parseSide(s);
    if (!groups) return null;
  }
  if (ipv4Tail) groups = groups.concat(ipv4Tail);
  return groups.length === 8 ? groups : null;
}

/**
 * Normalize an address string (socket `remoteAddress` or `X-Forwarded-For` entry) into its
 * rate-limit / ban key:
 *   - IPv4 stays as-is;
 *   - IPv4-mapped IPv6 (`::ffff:a.b.c.d`, dotted or hex form) folds to IPv4;
 *   - IPv6 collapses to its /64 prefix, rendered as `xxxx:xxxx:xxxx:xxxx::/64`;
 *   - zone ids (`%eth0`), surrounding brackets and whitespace are removed.
 * Unparseable input is returned lower-cased/trimmed (fail-safe: still a stable key).
 */
export function normalizeIpKey(raw) {
  if (typeof raw !== 'string') return 'unknown';
  let s = raw.trim();
  if (!s) return 'unknown';
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end > 0) s = s.slice(1, end);
  }
  const zone = s.indexOf('%');
  if (zone > 0) s = s.slice(0, zone);
  if (!s.includes(':')) return s;
  const groups = parseIpv6(s);
  if (!groups) return s.toLowerCase();
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
    return `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
  }
  return groups.slice(0, 4).map((h) => h.toString(16).padStart(4, '0')).join(':') + '::/64';
}