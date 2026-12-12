// Entry for the vendored post-quantum bundle (shared/pq-lib.mjs): the hybrid
// key encapsulation of X25519 with ML-KEM-768 (X-Wing, draft-connolly-cfrg-
// xwing-kem) from @noble/post-quantum, with the curve and hashes it needs.
// Bundled by `npm run vendor` with esbuild; shared/pq.js loads it when the
// first sealed note needs it.
export { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js';
