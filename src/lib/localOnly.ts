/**
 * Local-only (server-free) build flag for the iOS IPA.
 *
 * Set with VITE_SONORA_LOCAL_ONLY=true (see .env.capacitor / `npm run
 * build:ios`). When false — the normal web/server build — every branch
 * guarded by this flag is dead code and behavior is unchanged.
 *
 * In local-only mode there is no Sonora server: a synthetic guest session
 * opens the on-device library, catalog/playback go straight to InnerTube
 * from the device, and account/social/server UI is hidden.
 */
export const LOCAL_ONLY = import.meta.env.VITE_SONORA_LOCAL_ONLY === 'true';
