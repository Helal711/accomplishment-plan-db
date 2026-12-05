import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface SafeStorageLike {
  isEncryptionAvailable: () => boolean;
  encryptString: (plainText: string) => Buffer;
  decryptString: (encrypted: Buffer) => string;
}

export type EncryptionBackend = 'electron_safe_storage_dpapi' | 'ephemeral_test_key';

const CIPHER_PREFIX = 'enc:v1:';
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;

/**
 * Application-level AES-256-GCM encryption for sensitive SQLite payloads.
 *
 * On Windows Desktop (Electron), the 256-bit Data Encryption Key (DEK) is wrapped
 * using Electron's `safeStorage` (backed by Windows DPAPI bound to the current OS user)
 * and persisted only as encrypted ciphertext in `<userData>/vault.key`.
 *
 * Security notes:
 * - Never stores plaintext keys on disk in production Electron builds.
 * - Uses a unique cryptographically random 96-bit IV per encrypted row/payload.
 * - Authenticated encryption (GCM tag) prevents silent local tampering.
 * - Limitation: Relational SQLite index columns (id, owner_uid, month_year, task_number,
 *   status, sync_status) and SQLite file headers are unencrypted metadata unless SQLCipher
 *   full-file encryption is additionally compiled in.
 */
export class LocalPayloadCrypto {
  private readonly key: Buffer;
  public readonly backend: EncryptionBackend;

  private constructor(key: Buffer, backend: EncryptionBackend) {
    this.key = key;
    this.backend = backend;
  }

  static initialize(options: {
    userDataDir: string;
    safeStorage?: SafeStorageLike;
    allowTestFallback?: boolean;
    testKeyMaterial?: Buffer;
  }): LocalPayloadCrypto {
    const keyFilePath = path.resolve(options.userDataDir, 'vault.key');
    const normalizedBase = path.resolve(options.userDataDir) + path.sep;
    if (!keyFilePath.startsWith(normalizedBase)) {
      throw new Error('Invalid vault key path outside userData directory.');
    }

    fs.mkdirSync(options.userDataDir, { recursive: true });

    if (options.safeStorage && options.safeStorage.isEncryptionAvailable()) {
      if (fs.existsSync(keyFilePath)) {
        const wrapped = fs.readFileSync(keyFilePath);
        const hexKey = options.safeStorage.decryptString(wrapped);
        const keyBuf = Buffer.from(hexKey, 'hex');
        if (keyBuf.length !== 32) {
          throw new Error('Corrupted wrapped vault key length.');
        }
        return new LocalPayloadCrypto(keyBuf, 'electron_safe_storage_dpapi');
      }

      const freshKey = crypto.randomBytes(32);
      const wrapped = options.safeStorage.encryptString(freshKey.toString('hex'));
      fs.writeFileSync(keyFilePath, wrapped, { mode: 0o600 });
      return new LocalPayloadCrypto(freshKey, 'electron_safe_storage_dpapi');
    }

    if (options.allowTestFallback) {
      const testKey =
        options.testKeyMaterial && options.testKeyMaterial.length === 32
          ? options.testKeyMaterial
          : crypto.createHash('sha256').update(path.resolve(options.userDataDir)).digest();
      return new LocalPayloadCrypto(testKey, 'ephemeral_test_key');
    }

    throw new Error(
      'OS-backed encryption (Electron safeStorage / Windows DPAPI) is unavailable. Refusing to store unencrypted local payloads.'
    );
  }

  encryptJson(value: unknown): string {
    const plaintext = JSON.stringify(value ?? null);
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv(ALGORITHM, this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${CIPHER_PREFIX}${iv.toString('base64')}:${authTag.toString('base64')}:${ciphertext.toString('base64')}`;
  }

  decryptJson<T = Record<string, unknown>>(encoded: string | null | undefined): T | null {
    if (!encoded) return null;
    if (!encoded.startsWith(CIPHER_PREFIX)) {
      throw new Error('Encrypted payload format mismatch.');
    }
    const body = encoded.slice(CIPHER_PREFIX.length);
    const parts = body.split(':');
    if (parts.length !== 3) {
      throw new Error('Malformed encrypted payload envelope.');
    }
    const [ivB64, tagB64, dataB64] = parts;
    const iv = Buffer.from(ivB64, 'base64');
    const authTag = Buffer.from(tagB64, 'base64');
    const ciphertext = Buffer.from(dataB64, 'base64');

    const decipher = crypto.createDecipheriv(ALGORITHM, this.key, iv);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(plaintext) as T;
  }
}
