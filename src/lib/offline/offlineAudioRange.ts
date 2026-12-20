// Detect the installed worker version without fetching from the network.
let worker: ServiceWorker | null = null;
let supported: Promise<boolean> | undefined;

export async function offlineAudioRangeURL(id: string): Promise<string | undefined> {
  if (!/^ytm:[\w-]{11}$/.test(id) || !('serviceWorker' in navigator)) return;
  const controller = navigator.serviceWorker.controller;
  if (!controller) return;
  if (worker !== controller) {
    worker = controller;
    supported = new Promise(resolve => {
      const channel = new MessageChannel();
      const complete = (ok: boolean) => {
        clearTimeout(timer);
        channel.port1.close();
        resolve(ok);
      };
      const timer = setTimeout(() => complete(false), 300);
      channel.port1.onmessage = event => complete(event.data === true);
      try { controller.postMessage('sonora:offline-audio-v1', [channel.port2]); }
      catch { complete(false); }
    });
  }
  if (await supported && navigator.serviceWorker.controller === controller) {
    return new URL('/offline-audio/v1/' + encodeURIComponent(id), location.origin).href;
  }
}

