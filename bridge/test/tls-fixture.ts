import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

export interface TestTlsFiles {
  directory: string;
  certificate: string;
  privateKey: string;
  cleanup(): void;
}

/** Create a short-lived self-signed certificate for loopback integration tests only. */
export function createTestTlsFiles(): TestTlsFiles {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'oop-cp-tls-test-'));
  const certificate = path.join(directory, 'certificate.pem');
  const privateKey = path.join(directory, 'private-key.pem');
  const candidates = process.env.OPENSSL_BIN
    ? [process.env.OPENSSL_BIN]
    : (process.platform === 'win32'
      ? ['openssl.exe', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe']
      : ['openssl']);
  let lastError: unknown;

  for (const openssl of candidates) {
    try {
      execFileSync(openssl, [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
        '-subj', '/CN=localhost',
        '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
        '-keyout', privateKey,
        '-out', certificate,
      ], { stdio: 'ignore' });
      return {
        directory,
        certificate,
        privateKey,
        cleanup() {
          fs.rmSync(directory, { recursive: true, force: true });
        },
      };
    } catch (error) {
      lastError = error;
    }
  }

  fs.rmSync(directory, { recursive: true, force: true });
  throw new Error(`OpenSSL is required to create the local TLS integration fixture: ${String(lastError)}`);
}
