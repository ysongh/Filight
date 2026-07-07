import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { logWarn } from './log.js';

/** Locked blob layout: [12-byte nonce][ciphertext][16-byte GCM auth tag]. */
export const NONCE_LENGTH = 12;
export const TAG_LENGTH = 16;
export const KEY_LENGTH = 32;
export const KEY_FILENAME = 'key';

export function generateKey(): Buffer {
  return randomBytes(KEY_LENGTH);
}

export function encrypt(plain: Buffer, key: Buffer): Buffer {
  const nonce = randomBytes(NONCE_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]);
}

export function decrypt(blob: Buffer, key: Buffer): Buffer {
  if (blob.length < NONCE_LENGTH + TAG_LENGTH) {
    throw new Error(`encrypted blob is ${blob.length} bytes, shorter than nonce + auth tag`);
  }
  const nonce = blob.subarray(0, NONCE_LENGTH);
  const ciphertext = blob.subarray(NONCE_LENGTH, blob.length - TAG_LENGTH);
  const tag = blob.subarray(blob.length - TAG_LENGTH);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function parseKey(existing: string, keyPath: string): Buffer {
  const key = Buffer.from(existing, 'hex');
  if (key.length !== KEY_LENGTH) {
    throw new Error(`key file ${keyPath} is malformed: expected ${KEY_LENGTH} hex-encoded bytes`);
  }
  return key;
}

async function readExistingKey(
  dataDir: string,
  onWarn: (message: string) => void,
): Promise<{ keyPath: string; existing: string }> {
  const keyPath = path.join(dataDir, KEY_FILENAME);
  const stats = await fs.stat(keyPath);
  if ((stats.mode & 0o077) !== 0) {
    onWarn(
      `key file ${keyPath} has group/other permission bits (mode ${(stats.mode & 0o777).toString(8)}); run: chmod 600 ${keyPath}`,
    );
  }
  return { keyPath, existing: (await fs.readFile(keyPath, 'utf8')).trim() };
}

/**
 * Load the existing hex-encoded key from `<dataDir>/key` without creating it.
 * Restore/verify paths use this so a missing key is an operational error, not
 * a silently generated wrong key.
 */
export async function loadKey(
  dataDir: string,
  onWarn: (message: string) => void = logWarn,
): Promise<Buffer> {
  try {
    const { keyPath, existing } = await readExistingKey(dataDir, onWarn);
    return parseKey(existing, keyPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `encryption key not found at ${path.join(dataDir, KEY_FILENAME)}; restore the original key file or archive a session on this machine before retrieving`,
      );
    }
    throw err;
  }
}

/**
 * Load the hex-encoded key from `<dataDir>/key`, creating dir (0700) and
 * key (0600) lazily on first use. Key material never goes through the logger.
 */
export async function loadOrCreateKey(
  dataDir: string,
  onWarn: (message: string) => void = logWarn,
): Promise<Buffer> {
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(dataDir, KEY_FILENAME);

  let existing: string;
  try {
    ({ existing } = await readExistingKey(dataDir, onWarn));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
    const key = generateKey();
    // 'wx' refuses to overwrite: if a concurrent archive won the race, fall through to re-read.
    try {
      await fs.writeFile(keyPath, `${key.toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
      return key;
    } catch (writeErr) {
      if ((writeErr as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw writeErr;
      }
      existing = (await fs.readFile(keyPath, 'utf8')).trim();
    }
  }

  return parseKey(existing, keyPath);
}
