// End-to-end encryption core (pure WebCrypto, no network, no app state).
//
// Each browser is a "device" with an ECDH P-256 key pair; its private key is created non-extractable.
// A message is encrypted once with a fresh AES-256-GCM content key. That key is then wrapped for every
// recipient device with a key derived from ECDH(sender device, recipient device) + HKDF-SHA-256.
// The server only ever stores and relays the resulting envelope string.

export const PREFIX = 'e2e1:';

export interface DeviceKeys {
  deviceId: string;
  privateKey: CryptoKey;
  publicKey: string; // base64 of the raw (65-byte) P-256 public point
}

export interface PeerDevice {
  deviceId: string;
  publicKey: string;
}

interface Envelope {
  d: string;                 // sender device id
  iv: string;                // content IV
  ct: string;                // content ciphertext
  k: Record<string, string>; // recipient device id -> IV + wrapped content key
}

const te = new TextEncoder();
const td = new TextDecoder();

export const toB64 = (buf: ArrayBuffer | Uint8Array) => {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
};
export const fromB64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));

export const isEncrypted = (body?: string | null) => typeof body === 'string' && body.startsWith(PREFIX);

export async function generateDeviceKeys(deviceId: string): Promise<DeviceKeys> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKey = toB64(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { deviceId, privateKey: pair.privateKey, publicKey };
}

const wrapKeyCache = new Map<string, Promise<CryptoKey>>();

/** AES-GCM key shared by this device and a peer device (same result on both sides). */
function sharedWrapKey(self: DeviceKeys, peerPublicKey: string): Promise<CryptoKey> {
  const id = `${self.deviceId}|${peerPublicKey}`;
  let key = wrapKeyCache.get(id);
  if (!key) {
    key = (async () => {
      const peer = await crypto.subtle.importKey('raw', fromB64(peerPublicKey), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
      const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, self.privateKey, 256);
      const hkdf = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
      return crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: te.encode('ekam-e2e-v1 wrap') },
        hkdf, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
      );
    })();
    key.catch(() => wrapKeyCache.delete(id));
    wrapKeyCache.set(id, key);
  }
  return key;
}

/** Encrypts text for the given devices. The room and sender are bound in as authenticated data. */
export async function seal(text: string, roomId: string, senderId: string, self: DeviceKeys, recipients: PeerDevice[]): Promise<string> {
  const contentKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(`${roomId}|${senderId}`) }, contentKey, te.encode(text));
  const rawKey = await crypto.subtle.exportKey('raw', contentKey);

  const k: Record<string, string> = {};
  for (const device of recipients) {
    const wrapKey = await sharedWrapKey(self, device.publicKey);
    const wiv = randomBytes(12);
    const wrapped = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: wiv, additionalData: te.encode(`${roomId}|${self.deviceId}|${device.deviceId}`) }, wrapKey, rawKey
    ));
    const packed = new Uint8Array(12 + wrapped.length);
    packed.set(wiv);
    packed.set(wrapped, 12);
    k[device.deviceId] = toB64(packed);
  }
  const envelope: Envelope = { d: self.deviceId, iv: toB64(iv), ct: toB64(ct), k };
  return PREFIX + btoa(JSON.stringify(envelope));
}

/** Sender device id of an envelope, and whether it carries a key for the given device. */
export function inspect(body: string, deviceId: string): { senderDeviceId: string; forThisDevice: boolean } {
  const env: Envelope = JSON.parse(atob(body.slice(PREFIX.length)));
  return { senderDeviceId: env.d, forThisDevice: Boolean(env.k?.[deviceId]) };
}

/** Decrypts an envelope. Throws if it was not addressed to this device or was tampered with. */
export async function open(body: string, roomId: string, senderId: string, self: DeviceKeys, senderPublicKey: string): Promise<string> {
  const env: Envelope = JSON.parse(atob(body.slice(PREFIX.length)));
  const mine = env.k?.[self.deviceId];
  if (!mine) throw new Error('not addressed to this device');
  const packed = fromB64(mine);
  const wrapKey = await sharedWrapKey(self, senderPublicKey);
  const rawKey = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: packed.slice(0, 12), additionalData: te.encode(`${roomId}|${env.d}|${self.deviceId}`) }, wrapKey, packed.slice(12)
  );
  const contentKey = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt']);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(env.iv), additionalData: te.encode(`${roomId}|${senderId}`) }, contentKey, fromB64(env.ct)
  );
  return td.decode(plain);
}

/** Human-comparable security code for a public key: 6 groups of 5 digits. */
export async function fingerprint(publicKey: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', fromB64(publicKey)));
  const groups: string[] = [];
  for (let i = 0; i < 6; i++) {
    const n = ((hash[i * 4] << 24) | (hash[i * 4 + 1] << 16) | (hash[i * 4 + 2] << 8) | hash[i * 4 + 3]) >>> 0;
    groups.push(String(n % 100000).padStart(5, '0'));
  }
  return groups.join(' ');
}
