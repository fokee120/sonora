import { registerPlugin } from '@capacitor/core';

import type { SonoraAudioPlugin } from './definitions';

const SonoraAudio = registerPlugin<SonoraAudioPlugin>('SonoraAudio', {
  // No web implementation: Sonora's web/PWA build keeps its HTMLAudioElement
  // engine. Calls on web reject with Capacitor's "not implemented" error.
});

export * from './definitions';
export { SonoraAudio };
