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

## Native audio plugin (Stage 3, integrated)

`plugins/sonora-audio/` is the Swift `SonoraAudio` plugin (dual AVPlayer
crossfade, EQ tap, Now Playing/remote commands, interruptions, background
URLSession downloads), consumed as a local `file:` dependency. Its
`src/definitions.ts` is the API source of truth; `src/lib/nativePlayer.ts`
adapts it to the HTMLAudioElement facade PlayerEngine uses, and
`tryNativeDownload` (audioSource.ts) awaits downloadComplete/Error events.
`cap sync ios` regenerates `CapApp-SPM/Package.swift` with the SonoraAudio
package (path `../../../plugins/sonora-audio`) and puts
`SonoraAudioPlugin` in `packageClassList`. The App target also links the
SonoraAudio product directly (pbxproj local package reference) so
AppDelegate can `import SonoraAudioPlugin` and forward
`handleEventsForBackgroundURLSession`. Deployment target 16.0 everywhere;
Info.plist `UIBackgroundModes=[audio]`.

Not wired yet: native crossfade (`configure`/`crossfadeDue`/`crossfadeTo`
unused — PlayerEngine returns early for crossfade in local-only mode) and
the optional native queue (JS owns the queue; lock-screen next/previous
arrive as unhandled remoteCommands). The Swift code has never been
compiled — first CI run is the first Xcode build (see compile risks in
`plugins/sonora-audio/README.md`).

## Migration

Settings → General → Library backup exports/imports playlists,
favorites, history and settings as JSON (export from the PWA, import in
the app). Downloaded audio moves via Downloads → backup/restore.
