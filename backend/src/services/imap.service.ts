// Alternative ingest gateway #2: encrypted IMAP app-password config + TLS connectivity probe (§6.2).
import * as tls from 'tls';
import { dbGet, dbRun } from '../db/database';
import { activeKeyId, decrypt, encrypt } from '../utils/crypto';

export interface ImapConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  tls?: boolean;
}

function encryptionKey(): string {
  const key = process.env.TOKEN_ENCRYPTION_KEY;
  if (!key || key.length < 16) throw new Error('Set TOKEN_ENCRYPTION_KEY (at least 16 characters) in .env');
  return key;
}

export async function saveImapConfig(userId: string, cfg: ImapConfig): Promise<void> {
  const keyId = activeKeyId();
  const payload = JSON.stringify({
    host: cfg.host.trim(),
    port: Number(cfg.port) || 993,
    username: cfg.username.trim(),
    password: cfg.password,
    tls: cfg.tls !== false,
  });
  await dbRun(
    `UPDATE users SET imap_config_enc = ?, token_key_id = COALESCE(token_key_id, ?) WHERE id = ?`,
    [encrypt(payload, encryptionKey(), keyId), keyId, userId],
  );
}

export async function loadImapConfig(userId: string): Promise<ImapConfig | null> {
  const row = await dbGet<{ imap_config_enc: string | null }>(`SELECT imap_config_enc FROM users WHERE id = ?`, [userId]);
  if (!row?.imap_config_enc) return null;
  try {
    return JSON.parse(decrypt(row.imap_config_enc, encryptionKey())) as ImapConfig;
  } catch {
    return null;
  }
}

export async function clearImapConfig(userId: string): Promise<void> {
  await dbRun(`UPDATE users SET imap_config_enc = NULL WHERE id = ?`, [userId]);
}

export async function testImapConnection(cfg: ImapConfig): Promise<{ ok: boolean; banner?: string; error?: string }> {
  return new Promise((resolve) => {
    const socket = tls.connect(
      { host: cfg.host, port: cfg.port || 993, servername: cfg.host, timeout: 6000 },
      () => {
        socket.once('data', (buf) => {
          const banner = buf.toString('utf8').trim().slice(0, 140);
          socket.end();
          resolve({ ok: banner.includes('* OK'), banner });
        });
      },
    );
    socket.on('timeout', () => {
      socket.destroy();
      resolve({ ok: false, error: 'IMAP connection timed out' });
    });
    socket.on('error', (err) => {
      resolve({ ok: false, error: err.message });
    });
  });
}
