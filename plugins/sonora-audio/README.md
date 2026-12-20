# SonoraAudio — native AVPlayer plugin for Sonora iOS

Capacitor 8.7 local plugin (Swift, iOS 16+ deployment target — audit
`PORTABILITY.md` §7 recommends 16+ for WKWebView `AbortSignal` support;
Capacitor 8's own floor is 15). No app extensions, no entitlements beyond
the `audio` background mode.

**Ownership split:** JS/TS keeps the queue, shuffle/repeat, recommendations
and stream-URL resolution (`resolveUrl` seam). The plugin owns playback
mechanics only: dual AVPlayers, crossfade ramps, the 7-band EQ tap, audio
session, Now Playing / remote commands, interruptions, and URLSession
downloads. Track URLs are supplied by JS on every load; the plugin never
resolves, caches or persists a stream URL (googlevideo URLs expire ~6 h
and are IP-bound — see stage0 LOG).

> **Not compiled.** This was written on a Linux VM with no iOS toolchain.
> Signatures were checked against Capacitor 8 SPM plugin conventions and
> well-known AVFoundation/MediaToolbox APIs, but the first Xcode build
> will likely surface small Swift errors. Compile-risk areas are listed
> at the bottom — start there if the build breaks.

## Layout

```
plugins/sonora-audio/
  package.json            npm name "sonora-audio" (see naming note below)
  Package.swift           SPM manifest (Capacitor 8 default route)
  SonoraAudio.podspec     CocoaPods fallback
  rollup.config.mjs / tsconfig.json
  src/definitions.ts      TS contract — source of truth for the API
  src/index.ts            registerPlugin('SonoraAudio')
  ios/Sources/SonoraAudioPlugin/
    SonoraAudioPlugin.swift   Capacitor bridge (CAPBridgedPlugin)
    NativePlayer.swift        dual-player core, crossfade, events, queue
    EqualizerTap.swift        MTAudioProcessingTap + RBJ biquads
    NowPlayingController.swift session, Now Playing, remote, interruptions
    DownloadManager.swift     URLSession background/foreground downloads
    Support.swift             source/path parsing, shared types
  ios/Tests/SonoraAudioPluginTests/EqualizerTests.swift
```

Naming note: the Capacitor CLI derives the SPM package/product name from
the npm name (`sonora-audio` → `SonoraAudio`). `Package.swift` name and
library product must stay `SonoraAudio`, and `jsName` must stay
`SonoraAudio` to match `registerPlugin`. The Swift class is
`SonoraAudioPlugin` (`@objc(SonoraAudioPlugin)` — required for the CLI's
`packageClassList` scan).

## API surface (see `src/definitions.ts` for exact types)

Methods: `configure`, `load`, `preloadNext`, `crossfadeTo`,
`cancelCrossfade`, `play`, `pause`, `stop`, `seekTo`, `setRate`,
`setVolume`, `getState`, `setQueue`, `next`, `previous`, `setEq`,
`getEq`, `setNowPlaying`, `download`, `cancelDownload`, `resumeDownload`,
`fileInfo`, `deleteFile`, `probe`.

Events: `timeUpdate` (throttled, default 500 ms), `stateChange`,
`ended`, `buffering`, `error`, `remoteCommand`, `interruption`,
`routeChange`, `crossfadeDue`, `downloadProgress`, `downloadComplete`,
`downloadError`.

Key behaviours:

- **Sources:** `{url}` (remote or `file://`) or `{path}` (absolute sandbox
  path or Documents-relative, e.g. `downloads/ytm_abc.m4a` — raw path,
  NOT `Capacitor.convertFileSrc()`), plus optional `id` echoed in events
  and Now Playing metadata.
- **Crossfade:** dual AVPlayer, equal-power volume ramps at 20 Hz,
  configurable 1–12 s (Sonora preference range, default 5), master
  enable/disable via `configure`. Disabled or `seconds: 0` = hard switch.
  `preloadNext` buffers the inactive player so `crossfadeTo` with the
  same source starts instantly. In single-track mode the plugin emits
  `crossfadeDue` once when remaining ≤ fade window so JS can resolve the
  next URL and call `crossfadeTo` in time. (Deliberate deviation: Sonora's
  WebAudio fade was linear-gain; equal-power avoids the mid-fade dip.)
- **EQ:** `MTAudioProcessingTap` per item on both players, RBJ biquads
  matching Sonora exactly: 60 Hz lowshelf, 150/400/1k/2.5k/6k peaking
  Q 1.1, 12 kHz highshelf (WebAudio fixed shelf slope S=1), gains ±12 dB,
  preamp −12…0 applied as `preamp − max(0, maxGain)` trim. Presets:
  Flat `[0,0,0,0,0,0,0]`, Bass boost `[6,4,1,0,0,0,0]`,
  Vocals `[-2,-2,0,3,4,1,0]`, Bright `[-2,-1,0,0,1,3,5]`.
  Tap is installed even when EQ is disabled (pass-through), so toggling
  never reloads the item. Podcasts get EQ too (WebAudio bypassed them;
  native tap makes parity the odd choice — flip in JS by disabling EQ
  for podcasts if wanted).
- **Errors / re-resolve:** `error` events carry `httpStatus` from the
  AVPlayerItem error log when available, else from a 1-byte range probe
  of the failed URL. `needsReresolve: true` on 403/410 (expired or
  IP-changed googlevideo URL) with `currentTime` for resume. If the
  *incoming* crossfade track fails, the outgoing track keeps playing.
- **Background / lock screen:** `AVAudioSession .playback`, Now Playing
  (title/artist/album/artwork URL or path, elapsed, rate), remote
  play/pause/toggle/next/previous/seek/±15 s skip. Play/pause/seek/skip
  act natively (work while JS is suspended) and emit `remoteCommand`
  with `handled: true` for JS state sync. Next/previous without a native
  queue emit `handled: false` — JS must resolve + load. Interruptions
  pause and auto-resume only if it was playing and the system allows;
  route change `oldDeviceUnavailable` (headphones out) pauses.
- **Optional native queue:** `setQueue` with already-resolved sources
  auto-advances on `ended`, auto-crossfades when enabled, and makes
  lock-screen next/previous native. Recommended for local files only;
  remote URLs expire. `previous` restarts the track if >3 s in.
- **Downloads:** background `URLSession` by default (foreground optional),
  progress events throttled to 250 ms, HTTP ≥400 bodies never saved as
  audio, resume data persisted under `Documents/.sonora-resume/` and used
  by `resumeDownload` (URLSession continues with a ranged request).
  `download` resolves when the task starts; completion is an event.
  Events buffer until the bridge attaches, and JS should reconcile with
  `fileInfo` on launch. `deleteFile` refuses paths outside Documents.
- **Rate** 0.25–4, persists across tracks. **Volume** 0–1 (mute = 0).
  **Seek** uses 0.25 s tolerance (exact seeks stall on remote fMP4).

## Integration (done — in-repo layout)

The plugin lives in this repo at `plugins/sonora-audio/` and is wired in:

- Root `package.json`: `"sonora-audio": "file:./plugins/sonora-audio"`.
  `main`/`module`/`types` point at `src/index.ts`, so Vite/tsc compile the
  TS source directly — no committed `dist/` and no plugin build step in
  CI. (`npm run build` in this directory still produces a standalone
  tsc+rollup `dist/` if the plugin is ever packaged separately.)
- `npx cap sync ios` discovers it in `node_modules` (symlink), adds the
  `SonoraAudio` package/product to `ios/App/CapApp-SPM/Package.swift`
  (path `../../../plugins/sonora-audio`) and `SonoraAudioPlugin` to
  `packageClassList` in the generated `capacitor.config.json`.
- App target also depends on the `SonoraAudio` product directly
  (`XCLocalSwiftPackageReference "../../plugins/sonora-audio"` in
  `project.pbxproj`) so `AppDelegate.swift` can `import SonoraAudioPlugin`
  for the background-URLSession forwarding below — SPM only allows
  importing direct dependencies. `cap sync` does not touch the pbxproj,
  so this survives syncs; do not remove it when regenerating `ios/`.
- Deployment target iOS 16.0 everywhere (app target, `Package.swift`
  `.iOS(.v16)`, podspec). Info.plist already carries
  `UIBackgroundModes = [audio]`; no entitlements/extensions/privacy
  strings needed.
- AppDelegate forwards background-download wake-ups:

  ```swift
  import SonoraAudioPlugin

  func application(_ application: UIApplication,
                   handleEventsForBackgroundURLSession identifier: String,
                   completionHandler: @escaping () -> Void) {
      SonoraAudioPlugin.handleBackgroundSessionEvents(
          identifier: identifier, completionHandler: completionHandler)
  }
  ```

- JS side: `src/lib/nativePlayer.ts` imports `{ SonoraAudio }` from
  `sonora-audio` and adapts it to the HTMLAudioElement facade PlayerEngine
  uses; `src/lib/audio/audioSource.ts` (`tryNativeDownload`) awaits the
  downloadComplete/downloadError events. Remote play/pause/seek arrive
  `handled: true` (already acted on natively) and PlayerEngine syncs
  state instead of re-executing; next/previous arrive unhandled and JS
  resolves + loads. Crossfade is NOT wired yet: PlayerEngine still
  returns early for crossfade in local-only mode, so `configure` /
  `crossfadeDue` / `crossfadeTo` are unused until that wiring lands.

## Compile risks (honest list, in likely order)

1. **`MTAudioProcessingTapCallbacks` field assignment** (`EqualizerTap.swift`):
   C-struct import details — ``callbacks.`init` `` backtick escaping, and
   whether the closure literals convert to the C function-pointer types
   without explicit type annotations. If this fails, switch to the
   memberwise initializer with all fields, or annotate each closure with
   its `MTAudioProcessingTap*Callback` typealias.
2. **Capacitor bridge types** (`SonoraAudioPlugin.swift`): `call.options`
   assumed `[String: Any]`; `getBool/getDouble/getInt` assumed to return
   optionals; `notifyListeners(_:data:)` and `call.resolve([String: Any])`
   assumed. These match Capacitor 6/7 Swift API; verify against 8.7.
   `CAPBridgedPlugin` conformance (`identifier`/`jsName`/`pluginMethods`)
   is the documented SPM-era registration.
3. **KVO key paths** (`NativePlayer.swift`): `\.status`,
   `\.playbackBufferEmpty`, `\.playbackLikelyToKeepUp`,
   `\.timeControlStatus` — all standard, but `observe` closure parameter
   inference could need explicit types.
4. **`AVAsset.loadTracks(withMediaType:completionHandler:)`** — iOS 15+
   API, assumed present with that exact Swift name.
5. **MediaPlayer types**: `MPMediaItemArtwork(boundsSize:requestHandler:)`,
   `MPChangePlaybackPositionCommandEvent.positionTime`,
   `MPSkipIntervalCommandEvent.interval`, `MPNowPlayingInfoCenter.playbackState`.
6. **DownloadManager**: `task.cancel(byProducingResumeData:)` Swift name
   (`cancel(completionHandler:)`), `NSURLSessionDownloadTaskResumeData`
   userInfo key, `urlSessionDidFinishEvents(forBackgroundURLSession:)`.
7. **Swift 5.9 / Xcode 26 strictness**: possible warnings (not errors)
   around capturing `self` in `@Sendable` closures, `ObjectIdentifier`
   comparisons, and the `Record` class mutation from delegate queues.
   `Package.swift` keeps swift-tools 5.9 per Capacitor 8 guidance.
8. **Package.swift**: `.iOS(.v16)` needs swift-tools ≥5.7 (have 5.9) and
   an Xcode whose SDK knows it; `capacitor-swift-pm` `from: "8.0.0"`
   must resolve alongside the app's pinned `@capacitor/ios`.

## Needs on-device verification (cannot be proven from here)

1. **fMP4 itag-140 in AVPlayer** (stage0's open link): progressive
   playback, seek to 90%, background playback, lock-screen controls.
2. **EQ tap on remote progressive streams**: taps are known to work for
   local/remote files but not HLS; confirm the tap fires for googlevideo
   fMP4, confirm the processing format (assumed Float32, interleaved or
   not — both handled; non-float passes through silently), and A/B a
   preset against the PWA for level/curve parity. If the tap never fires
   on remote items, fallback is EQ only for downloaded files + hide
   EqualizerCard for streams (audit option 2).
3. **Crossfade**: no gap/click at ramp start (incoming item buffering),
   outgoing tail audibility, `crossfadeDue` timing vs resolve latency
   (~1 s InnerTube) — may need JS to pre-resolve earlier via `preloadNext`.
4. **403 path**: force an expired/IP-changed URL; confirm error log
   carries 403 (else the range probe does) and re-resolve + `startAt`
   resumes cleanly. Wi-Fi↔cellular switch mid-track is the real test.
5. **Background behaviour**: JS event delivery while locked (especially
   `ended`/`crossfadeDue` queue advance from JS), interruption resume
   (call/Siri), headphone-unplug pause, Now Playing artwork + elapsed
   drift, remote seek.
6. **Downloads**: background completion after app suspension/kill,
   resume after cancel and after network loss, progress sanity with
   googlevideo pacing (~0.64 MiB/s observed), offline playback of the
   saved `.m4a`, `probe` duration vs expected.
7. **Long-session**: memory (two players + taps), battery with EQ on,
   behaviour when the same track is loaded/crossfaded repeatedly.
