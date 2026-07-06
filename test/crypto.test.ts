import { describe, expect, it, vi } from 'vitest';
import { createDecipheriv, randomBytes } from 'node:crypto';
import { chmod, mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  KEY_FILENAME,
  KEY_LENGTH,
  NONCE_LENGTH,
  TAG_LENGTH,
  decrypt,
  encrypt,
  generateKey,
  loadOrCreateKey,
} from '../src/crypto.js';

describe('encrypt/decrypt', () => {
  it('round-trips byte-equal', () => {
    const key = generateKey();
    const plain = randomBytes(4096);
    const restored = decrypt(encrypt(plain, key), key);
    expect(restored.equals(plain)).toBe(true);
  });

  it('fails authentication when a ciphertext byte is tampered', () => {
    const key = generateKey();
    const blob = encrypt(Buffer.from('do not tamper with the flight recorder'), key);
    blob[NONCE_LENGTH + 3]! ^= 0xff;
    expect(() => decrypt(blob, key)).toThrow();
  });

  it('fails with the wrong key', () => {
    const blob = encrypt(Buffer.from('some payload'), generateKey());
    expect(() => decrypt(blob, generateKey())).toThrow();
  });

  it('rejects blobs shorter than nonce + tag', () => {
    expect(() => decrypt(Buffer.alloc(NONCE_LENGTH + TAG_LENGTH - 1), generateKey())).toThrow(
      /shorter than/,
    );
  });

  it('uses the locked layout [12-byte nonce][ciphertext][16-byte tag]', () => {
    const key = generateKey();
    const plain = Buffer.from('filight blob layout check');
    const blob = encrypt(plain, key);

    // GCM keeps ciphertext the same length as plaintext.
    expect(blob.length).toBe(NONCE_LENGTH + plain.length + TAG_LENGTH);

    // Decrypt with node:crypto directly at the locked offsets to prove the layout.
    const nonce = blob.subarray(0, NONCE_LENGTH);
    const ciphertext = blob.subarray(NONCE_LENGTH, blob.length - TAG_LENGTH);
    const tag = blob.subarray(blob.length - TAG_LENGTH);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(tag);
    const restored = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    expect(restored.equals(plain)).toBe(true);
  });
});

describe('loadOrCreateKey', () => {
  it('creates the data dir 0700 and key file 0600, then reuses the same key', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'filight-crypto-test-'));
    try {
      const dataDir = path.join(base, 'data');
      const first = await loadOrCreateKey(dataDir);
      expect(first.length).toBe(KEY_LENGTH);

      expect((await stat(dataDir)).mode & 0o777).toBe(0o700);
      expect((await stat(path.join(dataDir, KEY_FILENAME))).mode & 0o777).toBe(0o600);

      const second = await loadOrCreateKey(dataDir);
      expect(second.equals(first)).toBe(true);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('warns when an existing key file has group/other permission bits', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'filight-crypto-test-'));
    try {
      const dataDir = path.join(base, 'data');
      await loadOrCreateKey(dataDir);
      await chmod(path.join(dataDir, KEY_FILENAME), 0o644);

      const onWarn = vi.fn();
      await loadOrCreateKey(dataDir, onWarn);
      expect(onWarn).toHaveBeenCalledTimes(1);
      expect(onWarn.mock.calls[0]![0]).toMatch(/group\/other permission bits/);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('rejects a malformed key file', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'filight-crypto-test-'));
    try {
      const dataDir = path.join(base, 'data');
      const { writeFile, mkdir } = await import('node:fs/promises');
      await mkdir(dataDir, { recursive: true });
      await writeFile(path.join(dataDir, KEY_FILENAME), 'not-hex\n', { mode: 0o600 });
      await expect(loadOrCreateKey(dataDir, () => {})).rejects.toThrow(/malformed/);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
