#!/usr/bin/env node
// Generate / update / validate the AltStore-format source.json that SideStore reads.
//
// No dependencies (Node stdlib only). Used by .github/workflows/ios-ipa.yml on
// every tagged release, and runnable locally:
//
//   node scripts/ios/generate-source.mjs \
//     --ipa build/Sonora-1.0.0.ipa --version 1.0.0 --build 42 \
//     --download-url https://github.com/fokee120/sonora/releases/download/v1.0.0/Sonora-1.0.0.ipa \
//     --existing build/prev-source.json --out source.json
//
//   node scripts/ios/generate-source.mjs --check source.json
//   node scripts/ios/generate-source.mjs --self-test
//
// Format notes (AltStore "make a source" spec + SideStore quirks):
//   * versions[] is newest-first; versions[0] is the latest version.
//   * The legacy top-level app fields (version, buildVersion, versionDate,
//     versionDescription, downloadURL, size) are ALSO populated from
//     versions[0] — SideStore requires them even when versions[] is present.
//   * There is deliberately NO marketplaceID anywhere: SideStore refuses a
//     source that carries one (that field is AltStore PAL only).
//   * size is the exact IPA byte count; sha256 is included in versions[]
//     (optional in the spec, checked by clients that support it).
//   * appPermissions is deliberately omitted: AltStore cross-checks it
//     against the IPA's entitlements/privacy keys and refuses installs on
//     mismatch, so an inaccurate block is worse than none.

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

const BUNDLE_ID = 'com.fokee120.sonora';
const MAX_VERSIONS = 10;

const DEFAULTS = {
  sourceName: 'Sonora',
  sourceIdentifier: 'com.fokee120.sonora.source',
  subtitle: 'Your personal listening space',
  description:
    'Discover music, build playlists, and take your favorites offline with Sonora.',
  // Icon lives on main (stable across the ios-ipa branch lifecycle).
  iconURL:
    'https://raw.githubusercontent.com/fokee120/sonora/main/public/pwa-512x512.png',
  website: 'https://github.com/fokee120/sonora',
  tintColor: '#101312',
  developerName: 'fokee120',
  category: 'entertainment',
  minOSVersion: '15.0', // Capacitor 8 deployment target
};

function fail(message) {
  console.error(`generate-source: error: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) fail(`unexpected argument: ${token}`);
    const key = token.slice(2);
    if (key === 'self-test' || key === 'help') {
      args[key] = true;
    } else {
      if (i + 1 >= argv.length) fail(`--${key} needs a value`);
      args[key] = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

function isVersionString(value) {
  return typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value);
}

function isBuildString(value) {
  return typeof value === 'string' && /^\d+$/.test(value);
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

// Build one versions[] entry from the IPA on disk (exact size + sha256).
function versionEntry({ ipaPath, version, build, downloadURL, date, notes, minOSVersion }) {
  if (!existsSync(ipaPath)) fail(`IPA not found: ${ipaPath}`);
  const size = statSync(ipaPath).size;
  if (!Number.isSafeInteger(size) || size <= 0) fail(`IPA size is not positive: ${size}`);
  if (!isVersionString(version)) fail(`--version must be X.Y.Z, got: ${version}`);
  if (!isBuildString(build)) fail(`--build must be a non-negative integer string, got: ${build}`);
  let url;
  try {
    url = new URL(downloadURL);
  } catch {
    fail(`--download-url is not a valid URL: ${downloadURL}`);
  }
  if (url.protocol !== 'https:') fail(`--download-url must be https: ${downloadURL}`);
  const parsedDate = new Date(date);
  if (Number.isNaN(parsedDate.getTime())) fail(`--date is not a valid date: ${date}`);

  return {
    version,
    buildVersion: build,
    date: parsedDate.toISOString(),
    localizedDescription: notes,
    downloadURL,
    size,
    sha256: sha256File(ipaPath),
    minOSVersion,
  };
}

// Newest first: by date, then by numeric buildVersion, then by version.
function compareVersions(a, b) {
  const byDate = Date.parse(b.date) - Date.parse(a.date);
  if (byDate !== 0) return byDate;
  const byBuild = Number(b.buildVersion || 0) - Number(a.buildVersion || 0);
  if (byBuild !== 0) return byBuild;
  return b.version.localeCompare(a.version, undefined, { numeric: true });
}

function previousVersions(existingPath) {
  if (!existingPath) return [];
  if (!existsSync(existingPath)) {
    console.error(`generate-source: no existing source at ${existingPath}, starting fresh`);
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(existingPath, 'utf8'));
  } catch (error) {
    // A corrupt previous source should fail loudly, not silently truncate history.
    fail(`existing source is not valid JSON (${existingPath}): ${error.message}`);
  }
  const app = (parsed.apps || []).find((entry) => entry.bundleIdentifier === BUNDLE_ID);
  if (!app || !Array.isArray(app.versions)) return [];
  return app.versions;
}

function buildSource({ entry, existingPath, iconURL }) {
  const kept = previousVersions(existingPath).filter(
    (old) => !(old.version === entry.version && String(old.buildVersion) === entry.buildVersion),
  );
  const versions = [entry, ...kept].sort(compareVersions).slice(0, MAX_VERSIONS);
  const latest = versions[0];

  const app = {
    name: DEFAULTS.sourceName,
    bundleIdentifier: BUNDLE_ID,
    developerName: DEFAULTS.developerName,
    subtitle: DEFAULTS.subtitle,
    localizedDescription: DEFAULTS.description,
    iconURL,
    tintColor: DEFAULTS.tintColor,
    category: DEFAULTS.category,
    // Legacy top-level fields, mirrored from versions[0] for SideStore.
    version: latest.version,
    buildVersion: latest.buildVersion,
    versionDate: latest.date,
    versionDescription: latest.localizedDescription,
    downloadURL: latest.downloadURL,
    size: latest.size,
    versions,
  };

  return {
    name: DEFAULTS.sourceName,
    identifier: DEFAULTS.sourceIdentifier,
    subtitle: DEFAULTS.subtitle,
    description: DEFAULTS.description,
    iconURL,
    website: DEFAULTS.website,
    tintColor: DEFAULTS.tintColor,
    featuredApps: [BUNDLE_ID],
    apps: [app],
    news: [],
  };
}

function hasMarketplaceID(value) {
  if (Array.isArray(value)) return value.some(hasMarketplaceID);
  if (value && typeof value === 'object') {
    return Object.entries(value).some(
      ([key, child]) => key === 'marketplaceID' || hasMarketplaceID(child),
    );
  }
  return false;
}

// Schema self-check. Returns a list of problems (empty = valid).
function validateSource(source) {
  const problems = [];
  const check = (condition, message) => {
    if (!condition) problems.push(message);
  };

  check(source && typeof source === 'object', 'source is not an object');
  if (!source || typeof source !== 'object') return problems;
  check(typeof source.name === 'string' && source.name.length > 0, 'name missing');
  check(typeof source.identifier === 'string' && source.identifier.length > 0, 'identifier missing');
  check(!hasMarketplaceID(source), 'marketplaceID must not be present (SideStore refuses it)');
  check(Array.isArray(source.apps) && source.apps.length === 1, 'apps must contain exactly one app');
  if (!Array.isArray(source.apps) || source.apps.length !== 1) return problems;

  const app = source.apps[0];
  check(app.bundleIdentifier === BUNDLE_ID, `bundleIdentifier must be ${BUNDLE_ID}`);
  check(typeof app.name === 'string' && app.name.length > 0, 'app name missing');
  check(typeof app.developerName === 'string' && app.developerName.length > 0, 'developerName missing');
  check(/^https:\/\//.test(app.iconURL || ''), 'app iconURL must be https');
  check(Array.isArray(app.versions) && app.versions.length > 0, 'versions[] must be non-empty');
  if (!Array.isArray(app.versions) || app.versions.length === 0) return problems;

  app.versions.forEach((entry, index) => {
    const where = `versions[${index}]`;
    check(isVersionString(entry.version), `${where}.version must be X.Y.Z`);
    check(isBuildString(String(entry.buildVersion ?? '')), `${where}.buildVersion must be an integer string`);
    check(!Number.isNaN(Date.parse(entry.date || '')), `${where}.date must be a valid date`);
    check(/^https:\/\//.test(entry.downloadURL || ''), `${where}.downloadURL must be https`);
    check(
      Number.isSafeInteger(entry.size) && entry.size > 0,
      `${where}.size must be a positive integer byte count`,
    );
    if (entry.sha256 !== undefined) {
      check(/^[0-9a-f]{64}$/.test(entry.sha256), `${where}.sha256 must be lowercase hex sha256`);
    }
    if (index > 0) {
      check(
        compareVersions(app.versions[index - 1], entry) <= 0,
        'versions[] must be sorted newest-first',
      );
    }
  });

  const seen = new Set(app.versions.map((entry) => `${entry.version}+${entry.buildVersion}`));
  check(seen.size === app.versions.length, 'versions[] has duplicate (version, buildVersion) pairs');

  // Legacy fields must mirror versions[0] exactly.
  const latest = app.versions[0];
  check(app.version === latest.version, 'legacy version must equal versions[0].version');
  check(
    String(app.buildVersion) === String(latest.buildVersion),
    'legacy buildVersion must equal versions[0].buildVersion',
  );
  check(app.versionDate === latest.date, 'legacy versionDate must equal versions[0].date');
  check(
    app.versionDescription === latest.localizedDescription,
    'legacy versionDescription must equal versions[0].localizedDescription',
  );
  check(app.downloadURL === latest.downloadURL, 'legacy downloadURL must equal versions[0].downloadURL');
  check(app.size === latest.size, 'legacy size must equal versions[0].size');

  return problems;
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), 'sonora-source-test-'));
  const ipaPath = join(dir, 'Sonora-1.0.0.ipa');
  // Dummy IPA: content does not matter, only exact size + sha256 do.
  writeFileSync(ipaPath, Buffer.alloc(123456, 0x50));

  const first = buildSource({
    entry: versionEntry({
      ipaPath,
      version: '1.0.0',
      build: '1',
      downloadURL: 'https://github.com/fokee120/sonora/releases/download/v1.0.0/Sonora-1.0.0.ipa',
      date: '2026-12-21T00:00:00Z',
      notes: 'First iOS build.',
      minOSVersion: DEFAULTS.minOSVersion,
    }),
    existingPath: null,
    iconURL: DEFAULTS.iconURL,
  });
  let problems = validateSource(first);
  if (problems.length > 0) fail(`self-test first build invalid: ${problems.join('; ')}`);
  if (first.apps[0].size !== 123456) fail('self-test: size is not the exact dummy IPA size');

  // Merge a second, newer build over the first; then re-merge the same
  // (version, build) to prove de-duplication replaces instead of duplicating.
  const existingPath = join(dir, 'source.json');
  writeFileSync(existingPath, `${JSON.stringify(first, null, 2)}\n`);
  const secondEntry = versionEntry({
    ipaPath,
    version: '1.0.1',
    build: '2',
    downloadURL: 'https://github.com/fokee120/sonora/releases/download/v1.0.1/Sonora-1.0.1.ipa',
    date: '2026-12-22T00:00:00Z',
    notes: 'Second iOS build.',
    minOSVersion: DEFAULTS.minOSVersion,
  });
  const second = buildSource({ entry: secondEntry, existingPath, iconURL: DEFAULTS.iconURL });
  problems = validateSource(second);
  if (problems.length > 0) fail(`self-test merged build invalid: ${problems.join('; ')}`);
  if (second.apps[0].versions.length !== 2) fail('self-test: merge did not keep history');
  if (second.apps[0].version !== '1.0.1') fail('self-test: legacy fields did not move to newest');

  writeFileSync(existingPath, `${JSON.stringify(second, null, 2)}\n`);
  const rerun = buildSource({ entry: secondEntry, existingPath, iconURL: DEFAULTS.iconURL });
  if (rerun.apps[0].versions.length !== 2) fail('self-test: re-run duplicated a version entry');
  problems = validateSource(rerun);
  if (problems.length > 0) fail(`self-test re-run invalid: ${problems.join('; ')}`);

  // Negative checks: marketplaceID and legacy drift must be caught.
  const poisoned = JSON.parse(JSON.stringify(second));
  poisoned.apps[0].marketplaceID = 'should-not-be-here';
  if (validateSource(poisoned).length === 0) fail('self-test: marketplaceID was not rejected');
  const drifted = JSON.parse(JSON.stringify(second));
  drifted.apps[0].size += 1;
  if (validateSource(drifted).length === 0) fail('self-test: legacy size drift was not rejected');

  console.log('generate-source self-test: OK (dummy IPA 123456 bytes, merge + dedupe + validation)');
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    console.log(
      'Usage: generate-source.mjs --ipa <path> --version X.Y.Z --build N --download-url <https url> ' +
        '[--date ISO] [--notes text] [--existing source.json] [--icon-url url] [--min-os 15.0] [--out source.json]\n' +
        '       generate-source.mjs --check source.json\n' +
        '       generate-source.mjs --self-test',
    );
    return;
  }
  if (args['self-test']) {
    selfTest();
    return;
  }
  if (args.check) {
    let source;
    try {
      source = JSON.parse(readFileSync(args.check, 'utf8'));
    } catch (error) {
      fail(`cannot read/parse ${args.check}: ${error.message}`);
    }
    const problems = validateSource(source);
    if (problems.length > 0) fail(`${args.check} is invalid:\n  - ${problems.join('\n  - ')}`);
    console.log(`${args.check}: valid AltStore/SideStore source`);
    return;
  }

  for (const required of ['ipa', 'version', 'build', 'download-url']) {
    if (!args[required]) fail(`--${required} is required (or use --check / --self-test)`);
  }

  const entry = versionEntry({
    ipaPath: args.ipa,
    version: args.version,
    build: args.build,
    downloadURL: args['download-url'],
    date: args.date || new Date().toISOString(),
    notes: args.notes || `Sonora ${args.version} for iOS.`,
    minOSVersion: args['min-os'] || DEFAULTS.minOSVersion,
  });
  const source = buildSource({
    entry,
    existingPath: args.existing || null,
    iconURL: args['icon-url'] || DEFAULTS.iconURL,
  });
  const problems = validateSource(source);
  if (problems.length > 0) fail(`generated source is invalid:\n  - ${problems.join('\n  - ')}`);

  const out = args.out || 'source.json';
  writeFileSync(out, `${JSON.stringify(source, null, 2)}\n`);
  console.log(
    `wrote ${out}: Sonora ${entry.version} (build ${entry.buildVersion}), ` +
      `${entry.size} bytes, ${source.apps[0].versions.length} version(s) listed`,
  );
}

main();
