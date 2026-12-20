# Sonora iOS (Capacitor) build

Server-free local-only app: catalog/playback resolve on-device
(InnerTube + VISIONOS resolver), downloads are `.m4a` files in the app
sandbox, library lives in IndexedDB. Bundle ID `com.fokee120.sonora`,
deployment target iOS 16.0, background audio enabled, no app extensions.

## Local / CI steps (macOS runner for the Xcode build)

```sh
npm ci
npm run build:ios     # vite --mode capacitor (.env.capacitor: LOCAL_ONLY + HIDE_COMICS, no PWA/SW)
npx cap sync ios      # copies dist -> ios/App/App/public, regenerates CapApp-SPM/Package.swift
# then xcodebuild the ios/App/App.xcodeproj scheme "App" (unsigned for SideStore)
```

`cap add ios` and `cap sync ios` both work on Linux (verified with
Capacitor 8.7.1, SPM — no CocoaPods). Only `xcodebuild`/signing needs
macOS. `ios/App/App/public/` and `capacitor.config.json` are generated
(gitignored) — CI must run the two commands above before building; a
fresh clone has no web assets in the Xcode project until then.

## Native audio plugin (Stage 3)

`src/lib/nativePlayer.ts` defines the `SonoraAudio` plugin contract
(load/preloadNext/play/pause/seekTo/setVolume/setRate/crossfadeTo/setEq/
setNowPlaying/download/cancelDownload/probe + timeUpdate/stateChange/
remoteCommand/interruption/routeChange/downloadProgress events).
Until the Swift plugin is linked into the App target,
`isNativePlayerAvailable()` is false and playback uses the WKWebView
`<audio>` element with resolved googlevideo URLs (no native
background/lock-screen controls, no crossfade/EQ). The plugin must be
registered under the exact name `SonoraAudio`; `cap sync` regenerates
`CapApp-SPM/Package.swift` from node_modules plugins only, so a local
plugin in the App target must not rely on editing that file.

## Migration

Settings → General → Library backup exports/imports playlists,
favorites, history and settings as JSON (export from the PWA, import in
the app). Downloaded audio moves via Downloads → backup/restore.
