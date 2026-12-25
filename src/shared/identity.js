/**
 * Shared player identity helpers (browser + Node, zero dependencies).
 *
 * Hearthstone-style tags: nicknames may collide, so every server-issued identity also gets a
 * server-assigned 4-digit discriminator shown as `昵称#1234`. The discriminator is never typed
 * by the user (the `#` character is stripped from nicknames) and is unique per nickname.
 * The portable identity code (`p2p1.<playerId>.<secret>`) lets a player import the same
 * identity on another device; it contains the secret and must never be shown on a leaderboard.
 */

export const IDENTITY_NAME_MAX = 19;
export const DISCRIMINATOR_MIN = 1000;
export const DISCRIMINATOR_MAX = 9999;
export const DISCRIMINATOR_RE = /^[0-9]{4}$/;
export const IDENTITY_PLAYER_ID_RE = /^[A-Za-z0-9_-]{6,48}$/;
export const IDENTITY_SECRET_RE = /^[A-Za-z0-9_-]{32,64}$/;
export const IDENTITY_CODE_PREFIX = 'p2p1';
const IDENTITY_CODE_RE = /^p2p1\.([A-Za-z0-9_-]{6,48})\.([A-Za-z0-9_-]{32,64})$/;
/** Zero-width, bidi and other invisible format characters: stripped so nicknames cannot be made to look identical. */
export const INVISIBLE_CHARS_RE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/** Remove invisible/bidi format characters (visible characters are left untouched). */
export function stripInvisibleChars(raw) {
  return String(raw === undefined || raw === null ? '' : raw).replace(INVISIBLE_CHARS_RE, '');
}

/** Strip control chars, angle brackets, `#`, invisible format chars; NFC-normalize, trim, cap length. */
export function normalizeIdentityName(raw) {
  return String(raw === undefined || raw === null ? '' : raw)
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>#＃]/g, '')
    .replace(INVISIBLE_CHARS_RE, '')
    .trim()
    .slice(0, IDENTITY_NAME_MAX);
}

/** Case-insensitive nickname key used for discriminator uniqueness. */
export function identityNameKey(name) {
  return normalizeIdentityName(name).toLowerCase();
}

/** `小明` + `4821` -> `小明#4821`; without a valid discriminator returns the plain nickname. */
export function formatDisplayName(name, discriminator) {
  const clean = String(name === undefined || name === null ? '' : name);
  const disc = typeof discriminator === 'string' ? discriminator : '';
  return DISCRIMINATOR_RE.test(disc) ? `${clean}#${disc}` : clean;
}

/**
 * Portable identity code for switching devices (contains the secret).
 * @param {{playerId?: string, secret?: string}} [opts]
 */
export function buildIdentityCode({ playerId, secret } = {}) {
  if (typeof playerId !== 'string' || !IDENTITY_PLAYER_ID_RE.test(playerId)) throw new Error('buildIdentityCode: invalid playerId');
  if (typeof secret !== 'string' || !IDENTITY_SECRET_RE.test(secret)) throw new Error('buildIdentityCode: invalid secret');
  return `${IDENTITY_CODE_PREFIX}.${playerId}.${secret}`;
}

/** Parse an identity code; returns `{ playerId, secret }` or null. */
export function parseIdentityCode(code) {
  if (typeof code !== 'string') return null;
  const m = IDENTITY_CODE_RE.exec(code.trim());
  if (!m) return null;
  return { playerId: m[1], secret: m[2] };
}