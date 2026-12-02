import * as crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const KEY_LENGTH = 32;
const IV_LENGTH = 16;

function deriveKey(secret: string): Buffer {
  return crypto.scryptSync(secret, 'workday-tracker-salt', KEY_LENGTH);
}

/** Parses optional keyring from TOKEN_ENCRYPTION_KEYS (`k2=...,k1=...`) plus active TOKEN_ENCRYPTION_KEY. */
function getKeyRing(fallbackSecret: string): { activeKeyId: string; keys: Map<string, string> } {
  const activeKeyId = (process.env.TOKEN_ENCRYPTION_KEY_ID || 'k1').trim() || 'k1';
  const keys = new Map<string, string>();
  const rawRing = process.env.TOKEN_ENCRYPTION_KEYS || '';
  for (const part of rawRing.split(',')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      const id = part.slice(0, eq).trim();
      const val = part.slice(eq + 1).trim();
      if (id && val) keys.set(id, val);
    }
  }
  if (!keys.has(activeKeyId)) keys.set(activeKeyId, fallbackSecret);
  if (!keys.has('k1')) keys.set('k1', fallbackSecret);
  return { activeKeyId, keys };
}

export function activeKeyId(): string {
  return (process.env.TOKEN_ENCRYPTION_KEY_ID || 'k1').trim() || 'k1';
}

export function encrypt(plaintext: string, secret: string, keyId?: string): string {
  const kid = (keyId || activeKeyId()).trim();
  const key = deriveKey(secret);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  // v2 format supports key rotation: v2:keyId:iv:tag:ciphertext
  return [
    'v2',
    kid,
    iv.toString('base64'),
    tag.toString('base64'),
    encrypted.toString('base64'),
  ].join(':');
}

export function decrypt(ciphertext: string, secret: string): string {
  const parts = ciphertext.split(':');
  let keyId = 'k1';
  let ivB64: string;
  let tagB64: string;
  let dataB64: string;

  if (parts[0] === 'v2' && parts.length === 5) {
    [, keyId, ivB64, tagB64, dataB64] = parts;
  } else if (parts.length === 3) {
    [ivB64, tagB64, dataB64] = parts;
  } else {
    throw new Error('Invalid encrypted token format');
  }

  if (!ivB64 || !tagB64 || !dataB64) {
    throw new Error('Invalid encrypted token format');
  }

  const ring = getKeyRing(secret);
  const chosenSecret = ring.keys.get(keyId) || secret;
  const key = deriveKey(chosenSecret);

  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const data = Buffer.from(dataB64, 'base64');

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);

  return Buffer.concat([
    decipher.update(data),
    decipher.final(),
  ]).toString('utf8');
}

export function generateId(): string {
  return crypto.randomUUID();
}
