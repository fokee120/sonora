# Sonora for iOS — releases and SideStore

Sonora ships to iPhone as an **unsigned IPA** built by GitHub Actions
(`.github/workflows/ios-ipa.yml`, pinned `macos-26` runner). There is no
Apple Developer account and no signing secret in CI: SideStore re-signs the
IPA on the phone with your own Apple ID.

- Bundle ID: `com.fokee120.sonora`
- Comics are hidden and the app runs local-only in this build
  (`VITE_SONORA_HIDE_COMICS=true`, `VITE_SONORA_LOCAL_ONLY=true`).
- Minimum iOS: 16.0 (app + SonoraAudio plugin deployment target).

## Add the source in SideStore (once)

In SideStore: **Sources → +**, paste this URL, then install Sonora from it:

```
https://github.com/fokee120/sonora/releases/latest/download/source.json
```

That URL always resolves to the `source.json` attached to the newest
GitHub Release, so it never changes and updates show up in SideStore
automatically after each release. (A mirror copy is also committed to the
repo root as `source.json`, but the Release URL above is the one to add —
it survives branch merges and renames.)

Keep LocalDevVPN connected while SideStore installs, updates, or refreshes.

## The 7-day refresh

A free Apple ID signs apps for **7 days** at a time, and allows 3
sideloaded apps at once (SideStore itself is one of them). SideStore
renews the signature in the background while LocalDevVPN is connected and
the phone is on Wi-Fi; a Shortcuts automation running **Refresh All Apps**
nightly (phone charging, VPN on) makes this hands-off.

If Sonora stops opening, the signature lapsed — nothing is lost. Connect
LocalDevVPN, open SideStore → **My Apps**, refresh Sonora, and it opens
with its library intact. Updating to a newer version from the source also
re-signs and resets the 7 days.

## Cut a release

1. Make sure `package.json` version and the tag agree (e.g. both `1.0.0`).
   The tag wins if they differ, but keep them in sync anyway.
2. Tag and push:

   ```sh
   git tag v1.0.0
   git push origin v1.0.0
   ```

3. The **iOS IPA** workflow builds on `macos-26`, packages
   `Sonora-1.0.0.ipa`, generates `source.json` (exact IPA size + SHA-256,
   previous versions merged in), and publishes a GitHub Release with both
   files. It also commits the `source.json` mirror back to the source
   branch (`ios-ipa` for now, `main` after the merge) with `[skip ci]`.
4. Open SideStore, pull to refresh the source, tap **Update**.

Version scheme: marketing version from the tag (`v1.2.3` → `1.2.3`);
build number (`CFBundleVersion` / `buildVersion`) is the workflow run
number, which only ever increases. SideStore compares version first, then
build number, so always cut increasing tags. Re-running the same workflow
run reuses its build number and replaces the release assets — fine for
fixing a broken upload, but it will not look like a new update on the
phone; dispatch a fresh run or cut a new tag for that.

Releases must stay published and non-prerelease: `releases/latest` skips
drafts and prereleases, and the stable source URL depends on it.

## Test builds without a release

Pushing to the `ios-ipa` branch, or running the workflow manually
(**Actions → iOS IPA → Run workflow**, optional version override), builds
the same unsigned IPA and keeps it as a workflow artifact for 14 days
(`sonora-ios-<version>-<build>`). Download it, unzip, and install the
`.ipa` through SideStore manually if you just want to try a build. No
`source.json` is generated for these, since there is no Release asset for
it to point at.

## How the build works

1. Node 22 (same as the Checks workflow), `npm ci`.
2. `npm run build:ios` (`vite build --mode capacitor`; `.env.capacitor`
   sets the flags above and gates off the PWA/service worker).
   Deliberately not `npm run build`: that also bundles the Node server
   into `dist/server.cjs`, which must not ship inside the app. The
   workflow fails if `dist/server.cjs` or `dist/sw.js` appears.
3. `npx cap sync ios` against the committed `ios/` project (SPM, no
   CocoaPods). It copies `dist/` into `ios/App/App/public` and
   regenerates `CapApp-SPM/Package.swift` + `capacitor.config.json`,
   including the local `plugins/sonora-audio` plugin; the workflow then
   verifies SonoraAudio linkage and the background-audio Info.plist key.
   CI refuses to generate a fresh shell — the committed project carries
   the AppDelegate forwarding, deployment target and icon.
4. `xcodebuild archive` with `CODE_SIGNING_ALLOWED=NO`, marketing/build
   versions injected, then `Payload/App.app` is zipped into the IPA. The
   workflow verifies the bundle ID and versions inside the built
   `Info.plist` before packaging.
5. `scripts/ios/generate-source.mjs` writes and self-validates
   `source.json` (legacy top-level fields plus `versions[]`, no
   `marketplaceID` — SideStore refuses sources that carry one).
