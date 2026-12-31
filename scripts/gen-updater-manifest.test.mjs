// Fixture tests for the updater manifest generator
// (scripts/gen-updater-manifest.mjs).
//
// Every artifact and signature below is synthetic content written to a temp
// dir - no real fixture files, no real signing key.
//
// Pure Node, no test framework (mirrors scripts/check-updater-pubkey.test.mjs).
// Run: node scripts/gen-updater-manifest.test.mjs  (also a CI check step).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManifest, committedPubkey, parseArgs, verifySignature } from './gen-updater-manifest.mjs';

const GENERATOR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'gen-updater-manifest.mjs');

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (e) {
    failures.push(`${name}: ${e.message}`);
  }
}

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'updater-manifest-'));
}

function write(dir, name, content = 'synthetic content') {
  fs.writeFileSync(path.join(dir, name), content);
}

// Deterministic filler bytes, so each fixture is stable but per-label distinct.
function filler(label, n) {
  return Buffer.from(Array.from({ length: n }, (_, i) => (label.charCodeAt(i % label.length) + i) & 0xff));
}

// A plain-text minisign signature file with the exact shape the client's
// parser requires: an "untrusted comment:" header, a 74-byte signature line
// ("ED" + 8-byte key id + 64-byte signature), a "trusted comment: " line, and
// a 64-byte global signature. The bytes are filler, not a real signature.
function minisignText(label, { body, global } = {}) {
  const sigLine = body ?? Buffer.concat([Buffer.from('ED'), filler(`${label}-key`, 8), filler(label, 64)]).toString('base64');
  const globalLine = global ?? filler(`${label}-global`, 64).toString('base64');
  return `untrusted comment: signature from tauri secret key\n${sigLine}\ntrusted comment: timestamp:1794087098\tfile:fake\n${globalLine}\n`;
}

// Shaped like a real Tauri .sig: the minisign file above, base64-encoded onto a
// single line. That line is what the manifest's `signature` field must carry
// verbatim. (v0.5.0's real .sig files start "dW50cnVzdGVkIGNvbW1lbnQ6", i.e.
// base64 of "untrusted comment:".)
function minisignSig(label) {
  return Buffer.from(minisignText(label)).toString('base64');
}

// Writes a full set of three-platform artifacts + sigs, with a name pattern
// that resembles the real bundler output (underscore-separated, per the
// `collect release artifacts` globs in release.yml).
function writeHappyPathArtifacts(dir, { linux = true, windows = true, darwin = true, version = '0.5.1' } = {}) {
  if (linux) {
    write(dir, `Stalagmight_${version}_amd64.AppImage`);
    write(dir, `Stalagmight_${version}_amd64.AppImage.sig`, minisignSig('linux'));
  }
  if (windows) {
    write(dir, `Stalagmight_${version}_x64-setup.exe`);
    write(dir, `Stalagmight_${version}_x64-setup.exe.sig`, minisignSig('windows'));
  }
  if (darwin) {
    write(dir, 'Stalagmight.app.tar.gz');
    write(dir, 'Stalagmight.app.tar.gz.sig', minisignSig('darwin'));
  }
}

const BASE = { version: '0.5.1', tag: 'v0.5.1', notes: 'Release notes.' };

test('happy path: all three platforms', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir);
  const manifest = buildManifest({ ...BASE, dir, includeDarwin: true });
  assert.equal(manifest.version, '0.5.1');
  assert.equal(manifest.notes, 'Release notes.');
  assert.ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(manifest.pub_date));
  assert.deepEqual(Object.keys(manifest.platforms), ['linux-x86_64', 'windows-x86_64', 'darwin-aarch64']);
  assert.equal(manifest.platforms['linux-x86_64'].signature, minisignSig('linux').trim());
  assert.equal(manifest.platforms['windows-x86_64'].signature, minisignSig('windows').trim());
  assert.equal(manifest.platforms['darwin-aarch64'].signature, minisignSig('darwin').trim());
  assert.equal(
    manifest.platforms['linux-x86_64'].url,
    'https://github.com/Stalagmight/Stalagmight/releases/download/v0.5.1/Stalagmight_0.5.1_amd64.AppImage',
  );
});

test('darwin excluded when --include-darwin false', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir);
  const manifest = buildManifest({ ...BASE, dir, includeDarwin: false });
  assert.deepEqual(Object.keys(manifest.platforms), ['linux-x86_64', 'windows-x86_64']);
});

test('darwin excluded by default is not requested even if present', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir, { darwin: true });
  const manifest = buildManifest({ ...BASE, dir, includeDarwin: false });
  assert.ok(!('darwin-aarch64' in manifest.platforms));
});

test('missing sig fails', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir);
  fs.rmSync(path.join(dir, 'Stalagmight_0.5.1_amd64.AppImage.sig'));
  assert.throws(() => buildManifest({ ...BASE, dir, includeDarwin: true }), /missing Linux update signature/);
});

test('empty sig fails', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir);
  write(dir, 'Stalagmight_0.5.1_amd64.AppImage.sig', '');
  assert.throws(() => buildManifest({ ...BASE, dir, includeDarwin: true }), /signature is empty/);
});

test('the signature is the .sig content verbatim (a trailing newline is trimmed)', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir);
  write(dir, 'Stalagmight_0.5.1_amd64.AppImage.sig', `${minisignSig('linux')}\n`);
  const manifest = buildManifest({ ...BASE, dir, includeDarwin: true });
  assert.equal(manifest.platforms['linux-x86_64'].signature, minisignSig('linux'));
  assert.ok(manifest.platforms['linux-x86_64'].signature.startsWith('dW50cnVzdGVkIGNvbW1lbnQ6'));
});

test('garbage-but-non-empty sig fails (not base64)', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir);
  write(dir, 'Stalagmight_0.5.1_amd64.AppImage.sig', 'not a real signature, just some text\n');
  assert.throws(
    () => buildManifest({ ...BASE, dir, includeDarwin: true }),
    /not a single base64 line/,
  );
});

test('a plain-text minisign file fails: Tauri clients expect it base64-wrapped', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir);
  write(dir, 'Stalagmight_0.5.1_amd64.AppImage.sig', minisignText('linux'));
  assert.throws(
    () => buildManifest({ ...BASE, dir, includeDarwin: true }),
    /not a single base64 line/,
  );
});

test('base64 that does not decode to minisign fails', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir);
  write(dir, 'Stalagmight_0.5.1_amd64.AppImage.sig', Buffer.from('hello world, not a signature\n').toString('base64'));
  assert.throws(
    () => buildManifest({ ...BASE, dir, includeDarwin: true }),
    /does not decode to a minisign signature \(missing "untrusted comment:" header\)/,
  );
});

const wrap = (text) => Buffer.from(text).toString('base64');

function expectSigRejected(content, re) {
  const dir = makeDir();
  writeHappyPathArtifacts(dir);
  write(dir, 'Stalagmight_0.5.1_amd64.AppImage.sig', content);
  assert.throws(() => buildManifest({ ...BASE, dir, includeDarwin: true }), re);
}

test('a truncated sig fails, even when the cut leaves valid-looking base64', () => {
  const sig = minisignSig('linux');
  // Cut on a 4-character boundary so the outer base64 still looks well formed.
  const cut = sig.slice(0, Math.floor((sig.length * 0.75) / 4) * 4);
  expectSigRejected(cut, /does not decode to a minisign signature/);
});

test('a sig with its padding stripped fails (the client decodes strictly)', () => {
  const sig = minisignSig('linux');
  assert.ok(sig.endsWith('='), 'fixture must need padding for this test to mean anything');
  expectSigRejected(sig.replace(/=+$/, ''), /not a single base64 line/);
});

test('a sig with extra padding fails', () => {
  expectSigRejected(`${minisignSig('linux')}====`, /not a single base64 line/);
});

test('a signature line of the wrong size fails', () => {
  const short = Buffer.concat([Buffer.from('ED'), filler('k', 8), filler('s', 40)]).toString('base64');
  expectSigRejected(wrap(minisignText('linux', { body: short })), /74-byte Ed25519 signature/);
});

test('a signature line with an unknown algorithm fails', () => {
  const xx = Buffer.concat([Buffer.from('XX'), filler('k', 8), filler('s', 64)]).toString('base64');
  expectSigRejected(wrap(minisignText('linux', { body: xx })), /74-byte Ed25519 signature/);
});

test('a decoded sig missing its trusted comment fails', () => {
  const text = minisignText('linux').replace('\ntrusted comment: ', '\ncomment: ');
  expectSigRejected(wrap(text), /missing "trusted comment:" line/);
});

test('a global signature of the wrong size fails', () => {
  const text = minisignText('linux', { global: filler('g', 32).toString('base64') });
  expectSigRejected(wrap(text), /64-byte global signature/);
});

test('a decoded sig missing the base64 body line fails', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir);
  write(
    dir,
    'Stalagmight_0.5.1_amd64.AppImage.sig',
    Buffer.from('untrusted comment: signature from tauri secret key\n').toString('base64'),
  );
  assert.throws(
    () => buildManifest({ ...BASE, dir, includeDarwin: true }),
    /does not decode to a minisign signature \(second line is not base64\)/,
  );
});

test('missing artifact fails, naming the platform', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir, { windows: false });
  assert.throws(() => buildManifest({ ...BASE, dir, includeDarwin: true }), /no Windows update artifact found/);
});

test('missing darwin artifact fails only when --include-darwin true', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir, { darwin: false });
  assert.throws(() => buildManifest({ ...BASE, dir, includeDarwin: true }), /no macOS update artifact found/);
  assert.doesNotThrow(() => buildManifest({ ...BASE, dir, includeDarwin: false }));
});

test('ambiguous match fails, naming the candidates', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir, { darwin: false });
  write(dir, 'Stalagmight_0.5.1_arm64.AppImage');
  write(dir, 'Stalagmight_0.5.1_arm64.AppImage.sig', minisignSig('linux-2'));
  let err;
  try {
    buildManifest({ ...BASE, dir, includeDarwin: false });
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'expected buildManifest to throw');
  assert.match(err.message, /multiple Linux update artifacts matched/);
  assert.match(err.message, /Stalagmight_0\.5\.1_amd64\.AppImage/);
  assert.match(err.message, /Stalagmight_0\.5\.1_arm64\.AppImage/);
});

test('malformed --version fails', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir, { darwin: false });
  assert.throws(
    () => buildManifest({ ...BASE, version: 'not-a-version', dir, includeDarwin: false }),
    /not a valid version/,
  );
});

test('malformed --tag fails', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir, { darwin: false });
  assert.throws(
    () => buildManifest({ ...BASE, tag: 'not-a-tag', dir, includeDarwin: false }),
    /not a valid release tag/,
  );
});

test('a --tag missing the leading v fails', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir, { darwin: false });
  assert.throws(
    () => buildManifest({ ...BASE, tag: '0.5.1', dir, includeDarwin: false }),
    /not a valid release tag/,
  );
});

// Only X.Y.Z and X.Y.Z-rc.N (N from 1, no leading zero) are versions the
// pipeline publishes, the same pair scripts/release-channel.sh accepts. The old
// undotted candidate, the retired weekly shape and a leading zero are refused.
test('a --version other than X.Y.Z or X.Y.Z-rc.N fails', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir, { darwin: false });
  for (const version of ['0.5.1-rc1', '0.5.1-weekly.20260817', '0.5.1-rc.0', '0.5.1-rc.01', '0.5.1-beta.1']) {
    assert.throws(
      () => buildManifest({ ...BASE, version, dir, includeDarwin: false }),
      /not a valid version \(expected X\.Y\.Z or X\.Y\.Z-rc\.N\)/,
      version,
    );
  }
});

test('a --tag other than vX.Y.Z or vX.Y.Z-rc.N fails', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir, { darwin: false });
  for (const tag of ['v0.5.1-rc1', 'v0.5.1-weekly.20260817', 'v0.5.1-rc.0', 'v0.5.1-rc.01']) {
    assert.throws(
      () => buildManifest({ ...BASE, tag, dir, includeDarwin: false }),
      /not a valid release tag/,
      tag,
    );
  }
});

// A release candidate (#650): the manifest announces X.Y.Z-rc.N, the release
// is the vX.Y.Z-rc.N tag, and the artifacts on it are plain X.Y.Z, because
// only the app's baked STALAGMIGHT_PRERELEASE carries the rc.N.
test('candidate: --version X.Y.Z-rc.N passes through; URLs name the rc tag and the plain artifacts', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir, { version: '0.5.2' });
  const manifest = buildManifest({ version: '0.5.2-rc.1', tag: 'v0.5.2-rc.1', notes: 'n', dir, includeDarwin: true });
  assert.equal(manifest.version, '0.5.2-rc.1');
  assert.equal(
    manifest.platforms['linux-x86_64'].url,
    'https://github.com/Stalagmight/Stalagmight/releases/download/v0.5.2-rc.1/Stalagmight_0.5.2_amd64.AppImage',
  );
  assert.equal(
    manifest.platforms['windows-x86_64'].url,
    'https://github.com/Stalagmight/Stalagmight/releases/download/v0.5.2-rc.1/Stalagmight_0.5.2_x64-setup.exe',
  );
  assert.equal(
    manifest.platforms['darwin-aarch64'].url,
    'https://github.com/Stalagmight/Stalagmight/releases/download/v0.5.2-rc.1/Stalagmight.app.tar.gz',
  );
});

// The same, through the command line the release and repoint workflows run:
// argument parsing, --notes-file, the written file and its JSON, not just the
// exported function.
test('candidate end to end: the CLI writes an X.Y.Z-rc.N manifest', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir, { version: '0.5.2' });
  const notesFile = path.join(dir, 'notes.md');
  fs.writeFileSync(notesFile, 'Candidate notes.\n');
  const out = path.join(dir, 'latest-beta.json');
  const stdout = execFileSync(process.execPath, [
    GENERATOR,
    '--version', '0.5.2-rc.1',
    '--tag', 'v0.5.2-rc.1',
    '--dir', dir,
    '--notes-file', notesFile,
    '--out', out,
    '--include-darwin', 'false',
  ], { encoding: 'utf8' });
  assert.match(stdout, /version 0\.5\.2-rc\.1, 2 platform\(s\)/);
  const manifest = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(manifest.version, '0.5.2-rc.1');
  assert.equal(manifest.notes, 'Candidate notes.\n');
  assert.deepEqual(Object.keys(manifest.platforms), ['linux-x86_64', 'windows-x86_64']);
  assert.equal(
    manifest.platforms['linux-x86_64'].url,
    'https://github.com/Stalagmight/Stalagmight/releases/download/v0.5.2-rc.1/Stalagmight_0.5.2_amd64.AppImage',
  );
});

test('asset filenames are URL-encoded', () => {
  const dir = makeDir();
  write(dir, 'Stalagmight 0.5.1-setup.exe');
  write(dir, 'Stalagmight 0.5.1-setup.exe.sig', minisignSig('windows'));
  write(dir, 'Stalagmight_0.5.1_amd64.AppImage');
  write(dir, 'Stalagmight_0.5.1_amd64.AppImage.sig', minisignSig('linux'));
  const manifest = buildManifest({ ...BASE, dir, includeDarwin: false });
  assert.equal(
    manifest.platforms['windows-x86_64'].url,
    'https://github.com/Stalagmight/Stalagmight/releases/download/v0.5.1/Stalagmight%200.5.1-setup.exe',
  );
});

test('output key order is deterministic: version, notes, pub_date, platforms', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir);
  const manifest = buildManifest({ ...BASE, dir, includeDarwin: true });
  assert.deepEqual(Object.keys(manifest), ['version', 'notes', 'pub_date', 'platforms']);
});

test('missing notes falls back to an empty string, not a throw', () => {
  const dir = makeDir();
  writeHappyPathArtifacts(dir, { darwin: false });
  const { notes, ...rest } = BASE;
  const manifest = buildManifest({ ...rest, dir, includeDarwin: false });
  assert.equal(manifest.notes, '');
});

// --- parseArgs ---

test('parseArgs: happy path', () => {
  const opts = parseArgs([
    '--version', '0.5.1',
    '--tag', 'v0.5.1',
    '--dir', 'release-artifacts',
    '--notes', 'hello',
    '--out', 'latest-stable.json',
    '--include-darwin', 'true',
  ]);
  assert.deepEqual(opts, {
    version: '0.5.1',
    tag: 'v0.5.1',
    dir: 'release-artifacts',
    notes: 'hello',
    notesFile: undefined,
    out: 'latest-stable.json',
    includeDarwin: true,
  });
});

test('parseArgs: --include-darwin defaults to false when absent', () => {
  const opts = parseArgs(['--version', '0.5.1', '--tag', 'v0.5.1', '--dir', 'd', '--out', 'o.json']);
  assert.equal(opts.includeDarwin, false);
});

test('parseArgs: missing required flags are named together', () => {
  assert.throws(() => parseArgs(['--version', '0.5.1']), /--tag.*--dir.*--out|--tag[\s\S]*--dir[\s\S]*--out/);
});

test('parseArgs: --notes and --notes-file are mutually exclusive', () => {
  assert.throws(
    () =>
      parseArgs([
        '--version', '0.5.1',
        '--tag', 'v0.5.1',
        '--dir', 'd',
        '--out', 'o.json',
        '--notes', 'a',
        '--notes-file', 'b.md',
      ]),
    /mutually exclusive/,
  );
});

test('parseArgs: --include-darwin rejects anything but true/false', () => {
  assert.throws(
    () => parseArgs(['--version', '0.5.1', '--tag', 'v0.5.1', '--dir', 'd', '--out', 'o.json', '--include-darwin', 'yes']),
    /must be "true" or "false"/,
  );
});

// ── --verify-signature: the manifest's own signature ───────────────────────
//
// A throwaway keypair made with `tauri signer generate` (private half
// discarded); SIGNED_SIG is `tauri signer sign` over SIGNED_MANIFEST. The
// same vector pins the app's check (src-tauri/src/commands/update_manifest.rs),
// so the two verifiers agree with each other and with Tauri's real signer.
const TEST_PUBKEY =
  'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDlFMkM0MzFEQTcxMDAyQTYKUldTbUFoQ25IVU1zbnZEQ0h5MDhWVHVxMW42dXZZSjZoek04NmovRGRBUlpkZUY0TFl5SWNZME0K';
const OTHER_PUBKEY =
  'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDMzQTY4RUZBNzk1MUVGQUEKUldTcTcxRjUrbzZtTS9jOGFqNUgvaUs4c2Y4Y2NLcVE4T29SZXdQTlIvaWExRWVibWl5bW5hTUMK';
const SIGNED_MANIFEST =
  '{"version":"0.6.1","notes":"Synthetic manifest for signature tests.",' +
  '"pub_date":"2026-12-30T00:00:00.000Z","platforms":{"linux-x86_64":{' +
  '"url":"https://github.com/Stalagmight/Stalagmight/releases/download/v0.6.1/Stalagmight_0.6.1_amd64.AppImage",' +
  '"signature":"c3ludGhldGlj"}}}\n';
const SIGNED_SIG =
  'dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTbUFoQ25IVU1zbnBLOTRMUG9TNjZFTzRuWU9JM0xieHFwSitxZDQvVHFKRXhKTXcwQmE5SmJWa0JYY2RpMlA1UjcrNXdEa2VWQWFDYkVBeVA0YlFoY0dYQnRvT1gwWlFvPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NzAwNDc2CWZpbGU6bGF0ZXN0LXN0YWJsZS5qc29uCktwQ3J0NUF4QjlCQmI1d3lYOXBtK1djQUVyV1JFank5SkRsVmx2NXFvODRKcnltU2d4K3gwRGk4SmFIOHNlc0ZpeWNVVW90QjlreUZyMnllMXBKdER3PT0K';
const RELABELLED = SIGNED_MANIFEST.replace('"version":"0.6.1"', '"version":"9.9.9"');
const STABLE = 'latest-stable.json';
// The same bytes signed as latest-beta.json by the same throwaway key.
const BETA_SIG =
  'dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTbUFoQ25IVU1zbnA0c1VKSlpERjBnWEV6ZmI1NDRveW96YjJwaW0xZ1RzY2pYNU5nMXV0b1lUb1p6OW0reU4zVWI0WnB6T2U1TmdKVEFrWStDMU8rb09yTGxaaHZ6T3c0PQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NzAzMDg2CWZpbGU6bGF0ZXN0LWJldGEuanNvbgpRemFwQkcwcElXYUR4VWRvTDdjaHY3SGNXKzVkTDQxb0M4dzh1dFpWYlo1MEQ3MFRaTDJnaGxwNDF1OUZzQlBCdzRNMWNsK01EcHh0MDJsVmQvaWhEUT09Cg==';
// A second throwaway key (Node's Ed25519) and a legacy, non-prehashed "Ed"
// signature over the same bytes, signed as latest-stable.json.
const LEGACY_PUBKEY =
  'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEE0Qjc5Q0EyNThDM0NGNDkKUldSSno4TllvcHkzcE1qaUhPVlFoMXBDWGFIaTlIZzRKazViQ2E3UXFsMExpeFZRL2lUb3BCZjAK';
const LEGACY_SIG =
  'dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUldSSno4TllvcHkzcEJtOFl3ZlY2VjJrbTBQaUJBalhmZytwd0EveGJhbEgwTGlrSFovc2Z0Y3VaSkpBWmFBWWUycDBNSi83L0NSeEpmKzUyN0l5R3hOZksvUWo2VC9zOHdBPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NzAwNDc2CWZpbGU6bGF0ZXN0LXN0YWJsZS5qc29uClZOMzlZV0sxR2ZoMmRjeFZjTzJ4TkpMQ1MvOGdZallGdGMwbnBwKzdJZUl0RnRjT21QOUg3OUEzWHMxQ01MZEp6bkl4RnBxQU9iSWR4aWlJYTFmOUNRPT0K';

test('verifySignature: a manifest signed by the key verifies', () => {
  verifySignature(Buffer.from(SIGNED_MANIFEST), SIGNED_SIG, TEST_PUBKEY, STABLE);
});

test('verifySignature: a manifest whose version was edited after signing fails', () => {
  assert.notEqual(RELABELLED, SIGNED_MANIFEST);
  assert.throws(
    () => verifySignature(Buffer.from(RELABELLED), SIGNED_SIG, TEST_PUBKEY, STABLE),
    /does not match the data/,
  );
});

test('verifySignature: a signature from another key fails', () => {
  assert.throws(
    () => verifySignature(Buffer.from(SIGNED_MANIFEST), SIGNED_SIG, OTHER_PUBKEY, STABLE),
    /different key/,
  );
});

test('verifySignature: an edited trusted comment fails its global signature', () => {
  const text = Buffer.from(SIGNED_SIG, 'base64')
    .toString('utf8')
    .replace('timestamp:1798700476', 'timestamp:1798700477');
  assert.throws(
    () =>
      verifySignature(
        Buffer.from(SIGNED_MANIFEST),
        Buffer.from(text).toString('base64'),
        TEST_PUBKEY,
        STABLE,
      ),
    /trusted comment/,
  );
});

test('verifySignature: a signature made for another file name fails', () => {
  assert.throws(
    () => verifySignature(Buffer.from(SIGNED_MANIFEST), BETA_SIG, TEST_PUBKEY, STABLE),
    /another file/,
  );
  verifySignature(Buffer.from(SIGNED_MANIFEST), BETA_SIG, TEST_PUBKEY, 'latest-beta.json');
});

test('verifySignature: a legacy non-prehashed signature fails', () => {
  assert.throws(
    () => verifySignature(Buffer.from(SIGNED_MANIFEST), LEGACY_SIG, LEGACY_PUBKEY, STABLE),
    /prehashed/,
  );
});

test('verifySignature: an empty or malformed signature fails', () => {
  for (const sig of ['', 'not base64', minisignSig('filler')]) {
    assert.throws(
      () => verifySignature(Buffer.from(SIGNED_MANIFEST), sig, TEST_PUBKEY, STABLE),
      Error,
      sig,
    );
  }
});

test('committedPubkey: reads plugins.updater.pubkey and refuses an empty one', () => {
  const dir = makeDir();
  write(dir, 'conf.json', JSON.stringify({ plugins: { updater: { pubkey: TEST_PUBKEY } } }));
  assert.equal(committedPubkey(path.join(dir, 'conf.json')), TEST_PUBKEY);
  write(dir, 'empty.json', JSON.stringify({ plugins: { updater: { pubkey: ' ' } } }));
  assert.throws(() => committedPubkey(path.join(dir, 'empty.json')), /no plugins.updater.pubkey/);
});

function verifyCli(file) {
  try {
    execFileSync(process.execPath, [GENERATOR, '--verify-signature', file], { stdio: 'pipe' });
    return { status: 0, stderr: '' };
  } catch (e) {
    return { status: e.status, stderr: e.stderr.toString() };
  }
}

test('--verify-signature fails without a .sig next to the file', () => {
  const dir = makeDir();
  write(dir, 'latest-stable.json', SIGNED_MANIFEST);
  const { status, stderr } = verifyCli(path.join(dir, 'latest-stable.json'));
  assert.equal(status, 1);
  assert.match(stderr, /no signature next to it/);
});

test('--verify-signature fails for a key other than the committed one', () => {
  const dir = makeDir();
  write(dir, 'latest-stable.json', SIGNED_MANIFEST);
  write(dir, 'latest-stable.json.sig', SIGNED_SIG);
  const { status, stderr } = verifyCli(path.join(dir, 'latest-stable.json'));
  assert.equal(status, 1);
  assert.match(stderr, /different key/);
});

if (failures.length > 0) {
  console.error(`✗ ${failures.length} failed, ${passed} passed`);
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log(`✓ ${passed} updater-manifest generator tests passed`);
