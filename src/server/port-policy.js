/**
 * WHATWG Fetch forbidden ports ("bad ports") that browsers and Node fetch() refuse to connect to
 * (ERR_UNSAFE_PORT / TypeError bad port). Pure constants/helpers with zero runtime imports so both
 * the HTTP server listener and test/E2E port pickers can share the exact same policy.
 */
export const FORBIDDEN_FETCH_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080,
]);

/**
 * Returns true when a TCP port is unusable for fetch()/browser HTTP navigation (including non-integer
 * or out-of-range values). Used only for ephemeral (port 0) listener retries and free-port probes;
 * explicit non-ephemeral port configuration is left to the operator.
 * @param {number} port
 * @returns {boolean}
 */
export function isForbiddenFetchPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return true;
  return FORBIDDEN_FETCH_PORTS.has(port);
}
