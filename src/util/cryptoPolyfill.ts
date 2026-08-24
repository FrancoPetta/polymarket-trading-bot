// clob-client-v2 signs L2 (HMAC) headers with globalThis.crypto.subtle, which is only
// a global from Node 20+. On Node 18 we expose Node's webcrypto so order signing works.
// Harmless on Node 20+ (the guard skips when crypto is already present).
import { webcrypto } from 'node:crypto';

if (!(globalThis as { crypto?: unknown }).crypto) {
  (globalThis as { crypto?: unknown }).crypto = webcrypto;
}
