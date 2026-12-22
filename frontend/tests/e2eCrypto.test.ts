// Self-check for the E2E core. Run: node frontend/tests/e2eCrypto.test.ts
import assert from 'node:assert/strict';
import { seal, open, inspect, generateDeviceKeys, fingerprint, isEncrypted } from '../src/lib/e2eCrypto.ts';

const alice = await generateDeviceKeys('dev-alice');
const bob = await generateDeviceKeys('dev-bob');
const eve = await generateDeviceKeys('dev-eve');
const peers = [alice, bob].map(d => ({ deviceId: d.deviceId, publicKey: d.publicKey }));

const body = await seal('hello bob 👋', 'room-1', 'user-alice', alice, peers);
assert.ok(isEncrypted(body));
assert.ok(!body.includes('hello'), 'plaintext must not appear in the envelope');

// Recipient and sender's own device can read it.
assert.equal(await open(body, 'room-1', 'user-alice', bob, alice.publicKey), 'hello bob 👋');
assert.equal(await open(body, 'room-1', 'user-alice', alice, alice.publicKey), 'hello bob 👋');

// A device it was not addressed to cannot.
assert.equal(inspect(body, eve.deviceId).forThisDevice, false);
await assert.rejects(open(body, 'room-1', 'user-alice', eve, alice.publicKey));

// Moving it to another room or re-attributing the sender breaks authentication.
await assert.rejects(open(body, 'room-2', 'user-alice', bob, alice.publicKey));
await assert.rejects(open(body, 'room-1', 'user-eve', bob, alice.publicKey));

// A substituted sender key fails.
await assert.rejects(open(body, 'room-1', 'user-alice', bob, eve.publicKey));

// The private key cannot be exported.
await assert.rejects(crypto.subtle.exportKey('pkcs8', alice.privateKey));

assert.match(await fingerprint(alice.publicKey), /^\d{5}( \d{5}){5}$/);
console.log('e2eCrypto: all checks passed');
