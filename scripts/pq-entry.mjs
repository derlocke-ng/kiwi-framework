// Entry for the vendored post-quantum bundle (shared/pq-lib.mjs), from
// @noble/post-quantum with the curve and hashes it needs: the hybrid key
// encapsulation of X25519 with ML-KEM-768 (X-Wing, draft-connolly-cfrg-
// xwing-kem) that envelopes are sealed with, and ML-DSA-65 (FIPS 204), the
// signatures on key events and envelopes and of an ML-DSA CA in the vault.
// Bundled by `npm run vendor` with esbuild; shared/pq.js and shared/x509.js
// load it when the first sealed note or such a key needs it.
export { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js';
export { ml_dsa65 as mldsa65 } from '@noble/post-quantum/ml-dsa.js';
