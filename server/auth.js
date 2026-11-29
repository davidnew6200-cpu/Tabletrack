// Credentials and tokens. PINs are hashed with scrypt; tokens are random and stored only as SHA-256.
import { scryptSync, randomBytes, timingSafeEqual, createHash, createHmac } from 'node:crypto';

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function hashPin(pin) {
  if (!/^\d{4,6}$/.test(String(pin))) throw new Error('PIN must be 4–6 digits');
  const salt = randomBytes(16);
  const hash = scryptSync(String(pin), salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPin(pin, stored) {
  const [alg, saltHex, hashHex] = String(stored).split('$');
  if (alg !== 'scrypt' || !saltHex || !hashHex) return false;
  const want = Buffer.from(hashHex, 'hex');
  const got = scryptSync(String(pin ?? ''), Buffer.from(saltHex, 'hex'), want.length);
  return timingSafeEqual(want, got);
}

export const newToken = (prefix) => prefix + randomBytes(32).toString('base64url');
export const newSecret = () => randomBytes(32).toString('hex');

/** Signature printed into a table's QR link. Changes when the table's qr_version is bumped. */
export function tableSignature(secret, tableId, qrVersion) {
  return createHmac('sha256', secret).update(`${tableId}.${qrVersion}`).digest('base64url').slice(0, 22);
}
export function signatureMatches(secret, tableId, qrVersion, sig) {
  const want = Buffer.from(tableSignature(secret, tableId, qrVersion));
  const got = Buffer.from(String(sig || ''));
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Short code printed under the table QR; waiters type or scan it to verify delivery at the table. */
const CODE_ALPHABET = 'ACDEFGHJKMNPQRTUVWXY34679';
export function newVerifyCode() {
  const b = randomBytes(4);
  return Array.from(b, (x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join('');
}
