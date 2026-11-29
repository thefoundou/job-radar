// Generates a VAPID key pair for web push.
//   npm run vapid
// Put the public key in wrangler.jsonc (VAPID_PUBLIC_KEY) and store the private JWK as a secret:
//   npx wrangler secret put VAPID_PRIVATE_JWK   (paste the JSON line when prompted)
const { subtle } = globalThis.crypto;
const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const raw = new Uint8Array(await subtle.exportKey('raw', kp.publicKey));
const b64url = (u) => Buffer.from(u).toString('base64url');
const jwk = await subtle.exportKey('jwk', kp.privateKey);
console.log('VAPID_PUBLIC_KEY (put in wrangler.jsonc vars):');
console.log(b64url(raw));
console.log('\nVAPID_PRIVATE_JWK (secret — run `npx wrangler secret put VAPID_PRIVATE_JWK` and paste this line; for local dev put it in .dev.vars):');
console.log(JSON.stringify({ kty: jwk.kty, crv: jwk.crv, d: jwk.d, x: jwk.x, y: jwk.y }));
