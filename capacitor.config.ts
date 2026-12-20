import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.fokee120.sonora',
  appName: 'Sonora',
  webDir: 'dist',
  // CapacitorHttp is used explicitly (src/lib/innertube/transport.ts) for
  // InnerTube/provider calls so forbidden headers (User-Agent, Origin,
  // Referer) can be set natively. The global fetch/XHR patch stays OFF:
  // it would change Blob/streaming semantics the download code relies on.
  plugins: {
    CapacitorHttp: {
      enabled: false,
    },
    SplashScreen: {
      launchShowDuration: 0,
      backgroundColor: '#101312',
      showSpinner: false,
    },
  },
  ios: {
    // Sonora is a dark UI in every theme base; keep the web view from
    // flashing white behind the bubble splash.
    backgroundColor: '#101312',
    contentInset: 'never',
  },
};

export default config;
