import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';
import {VitePWA} from 'vite-plugin-pwa';
import {fullscreenVideoCache} from './src/lib/offline/fullscreenVideos.js';

export default defineConfig(({ command, mode }) => {
  // Capacitor (iOS IPA) build: no service worker / PWA shell — assets are
  // bundled in the app and the SW intercepts (/offline-audio etc.) have no
  // server to talk to. Gated on the build mode so web builds are unchanged.
  const localOnly = mode === 'capacitor' || process.env.VITE_SONORA_LOCAL_ONLY === 'true';
  const timestamp = new Date().toISOString().slice(0, 19).replace('T', '.').replace(/:/g, '').replace(/-/g, '.');
  const version = process.env.SONORA_BUILD_VERSION || (command === 'serve' ? 'dev' : timestamp);
  return {
    define: { 'import.meta.env.VITE_SONORA_VERSION': JSON.stringify(version) },
    plugins: [
      react(),
      tailwindcss(),
      ...(localOnly ? [] : [VitePWA({
        registerType: 'autoUpdate',
        // Register from the app so users can see when offline installation is ready.
        injectRegister: false,
        includeAssets: ['icon.svg', 'apple-touch-icon.png', 'pwa-192x192.png', 'pwa-512x512.png'],
        manifest: {
          id: '/',
          name: 'Sonora',
          short_name: 'Sonora',
          description: 'Music discovery, playlists, and offline listening with Sonora',
          theme_color: '#101312',
          background_color: '#101312',
          display: 'standalone',
          start_url: '/',
          scope: '/',
          icons: [
            {
              src: '/pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          importScripts: ['/offline-audio-worker.js', '/download-backup-worker.js'],
          clientsClaim: true,
          skipWaiting: true,
          globPatterns: ['**/*.{js,css,html,ico,png,svg,ttf,woff,woff2,webp}', 'themes/aero/intro.m4a'],
          cleanupOutdatedCaches: true,
          navigateFallback: '/index.html',
          navigateFallbackDenylist: [/^\/api/, /^\/share\/song\//, /^\/prism(?:\/|$)/, /^\/offline-video\//, /^\/offline-audio\//, /^\/offline-backup\//],
          runtimeCaching: [
            {
              urlPattern: ({ url, sameOrigin }) => sameOrigin && /^\/offline-video\/[\w-]{11}\.mp4$/.test(url.pathname),
              handler: 'CacheOnly',
              options: { cacheName: fullscreenVideoCache, rangeRequests: true },
            },
            {
              urlPattern: ({ request }) =>
                request.destination === 'style' ||
                request.destination === 'script' ||
                request.destination === 'worker',
              handler: 'StaleWhileRevalidate',
              options: {
                cacheName: 'static-resources',
              },
            },
            {
              urlPattern: ({ request }) => request.destination === 'image',
              handler: 'CacheFirst',
              options: {
                cacheName: 'images-cache',
                expiration: {
                  maxEntries: 100,
                  maxAgeSeconds: 30 * 24 * 60 * 60,
                },
              },
            },
          ],
        },
        devOptions: {
          // Development workers can activate during playback and reload the app.
          // Offline/PWA behavior remains enabled in production builds.
          enabled: false,
          type: 'module',
        },
      })]),
    ],
    build: {
      rollupOptions: {
        output: {
          manualChunks: {
            'react-vendor': ['react', 'react-dom', 'react-dom/client'],
            'motion-vendor': ['motion/react'],
          },
        },
      },
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {
        // Browser profiles, generated workers and test artifacts are not app
        // source. Reloading for their writes interrupts an active audio stream.
        ignored: ['**/.sonora/**', '**/dev-dist/**', '**/tests/**', '**/test-results/**', '**/playwright-report/**'],
      },
    },
  };
});
