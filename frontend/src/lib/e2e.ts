// Wires the E2E core into the app: device key storage, the server's public-key directory,
// key pinning, encrypt-on-send and decrypt-on-receive.
import { apiClient } from '../api/queries';
import { useChatStore } from '../store/chatStore';
import { DeviceKeys, PeerDevice, generateDeviceKeys, seal, open, inspect, isEncrypted, fingerprint } from './e2eCrypto';

/** The global public stream is readable by every user, so it is not end-to-end encrypted. */
export const PUBLIC_ROOM_ID = 'da3c6d7d-5a9e-4e4f-bbfb-dc874e4c278a';
export const isE2ERoom = (roomId?: string | null) => !!roomId && roomId !== 'general' && roomId !== PUBLIC_ROOM_ID;

const NOT_FOR_DEVICE = '🔒 Sent before this device was set up, so it cannot be read here.';
const UNREADABLE = '🔒 This message could not be verified and was hidden.';
const KEYS_UNAVAILABLE = '🔒 Encrypted message. Keys could not be loaded, reload to try again.';

// ── Device key storage (IndexedDB holds the non-extractable private key) ──────
function idb<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('ekam-e2e', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('devices');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction('devices', mode);
      const r = run(tx.objectStore('devices'));
      r.onsuccess = () => resolve(r.result as T);
      r.onerror = () => reject(r.error);
    };
  });
}

let devicePromise: Promise<DeviceKeys> | null = null;
let deviceOwner = '';

async function loadOrCreateDevice(userId: string): Promise<DeviceKeys> {
  let device = await idb<DeviceKeys | undefined>('readonly', s => s.get(userId));
  if (!device) {
    device = await generateDeviceKeys(crypto.randomUUID());
    await idb('readwrite', s => s.put(device, userId));
  }
  pin(device.deviceId, device.publicKey);
  await apiClient.put('/api/keys', { deviceId: device.deviceId, publicKey: device.publicKey });
  return device;
}

/** This browser's device keys for the user, created and registered on first use. */
export function getDevice(userId: string): Promise<DeviceKeys> {
  if (!devicePromise || deviceOwner !== userId) {
    deviceOwner = userId;
    devicePromise = loadOrCreateDevice(userId).catch(err => {
      devicePromise = null;
      throw err;
    });
  }
  return devicePromise;
}

// ── Key pinning: a device id keeps the public key first seen for it ──────────
const PIN_KEY = 'ekam-e2e-pins';
const pins: Record<string, string> = JSON.parse(localStorage.getItem(PIN_KEY) || '{}');
function pin(deviceId: string, publicKey: string): boolean {
  if (pins[deviceId] && pins[deviceId] !== publicKey) return false;
  if (!pins[deviceId]) {
    pins[deviceId] = publicKey;
    localStorage.setItem(PIN_KEY, JSON.stringify(pins));
  }
  return true;
}

const senderKeys = new Map<string, Promise<{ userId: string; publicKey: string }>>();
function senderDevice(deviceId: string) {
  let entry = senderKeys.get(deviceId);
  if (!entry) {
    entry = apiClient.get(`/api/keys/${deviceId}`).then(r => r.data);
    entry.catch(() => senderKeys.delete(deviceId));
    senderKeys.set(deviceId, entry);
  }
  return entry;
}

// ── Send / receive ───────────────────────────────────────────────────────────
/** Encrypts message text for every registered device of every room member (public stream: unchanged). */
export async function encryptForRoom(text: string, roomId: string, senderId: string): Promise<string> {
  if (!text || !isE2ERoom(roomId)) return text;
  const self = await getDevice(senderId);
  const { data } = await apiClient.get(`/api/rooms/${roomId}/keys`);
  const recipients: PeerDevice[] = (data.keys as PeerDevice[]).filter(d => {
    const trusted = pin(d.deviceId, d.publicKey);
    if (!trusted) console.warn(`[E2E] Key for device ${d.deviceId} changed; not encrypting to it.`);
    return trusted;
  });
  if (!recipients.some(d => d.deviceId === self.deviceId)) recipients.push(self);
  return seal(text, roomId, senderId, self, recipients);
}

async function decrypt(body: string, roomId: string, senderId: string, selfId: string): Promise<string> {
  const self = await getDevice(selfId);
  const { senderDeviceId, forThisDevice } = inspect(body, self.deviceId);
  if (!forThisDevice) return NOT_FOR_DEVICE;
  const sender = await senderDevice(senderDeviceId);
  if (sender.userId !== senderId || !pin(senderDeviceId, sender.publicKey)) return UNREADABLE;
  return open(body, roomId, senderId, self, sender.publicKey);
}

/** Security code of this browser's device key, for comparing with a contact in person. */
export async function mySecurityCode(userId: string): Promise<string> {
  return fingerprint((await getDevice(userId)).publicKey);
}

/** Security codes of every registered device of every room member, keyed by user id. */
export async function roomSecurityCodes(roomId: string): Promise<Record<string, string[]>> {
  const { data } = await apiClient.get(`/api/rooms/${roomId}/keys`);
  const codes: Record<string, string[]> = {};
  for (const d of data.keys as { userId: string; publicKey: string }[]) {
    (codes[d.userId] ||= []).push(await fingerprint(d.publicKey));
  }
  return codes;
}

/** Registers this device once signed in, and decrypts every encrypted message that reaches the store. */
export function startE2E(): () => void {
  const pending = new Set<string>();
  let registeredFor = '';
  const run = () => {
    const state = useChatStore.getState();
    if (!state.token) return;
    const jwt = state.parseJwt(state.token);
    const selfId: string = jwt.sub || jwt.id || '';
    if (!selfId) return;
    if (registeredFor !== selfId) {
      registeredFor = selfId;
      getDevice(selfId).catch(err => console.error('[E2E] Device registration failed:', err));
    }
    for (const m of state.messages) {
      const key = m.clientMessageId || m.id;
      if (!isEncrypted(m.body) || !key || pending.has(key)) continue;
      pending.add(key);
      decrypt(m.body, m.roomId, m.senderId, selfId)
        .catch(err => (err?.isAxiosError ? KEYS_UNAVAILABLE : UNREADABLE))
        .then(body => useChatStore.getState().updateMessageById(m.clientMessageId, { body, encrypted: true }))
        .finally(() => pending.delete(key));
    }
  };
  run();
  return useChatStore.subscribe(run);
}
