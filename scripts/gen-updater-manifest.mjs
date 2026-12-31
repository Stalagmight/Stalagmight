// Updater manifest generator (issue #579).
//
// Builds one Tauri v2 updater manifest (a static JSON; each platform entry
// carries its bundle's minisign signature, and the release workflow signs
// each published manifest file itself afterwards) from a directory of release
// artifacts. Two tracks exist, `latest-stable.json` and `latest-beta.json`,
// plus `latest-weekly.json` as a copy of the beta one for installs still set
// to the retired Weekly track (#650). This script emits ONE
// manifest per invocation; the release workflow picks the file name via
// `--out`, copies it to the other names the tag publishes
// (scripts/release-channel.sh decides which), and uploads them to the rolling
// `updater` GitHub release afterward (see docs/releasing.md).
//
// Usage:
//   node scripts/gen-updater-manifest.mjs \
//     --version 0.5.1 --tag v0.5.1 --dir release-artifacts \
//     --notes-file notes.md --out latest-stable.json [--include-darwin true]
//
// `--version` is what the updater compares against the running app's own
// version - it is the manifest version, not necessarily what the artifacts are
// named. A release candidate's is `X.Y.Z-rc.N` while its artifacts stay plain
// `X.Y.Z` (the MSI bundler rejects a non-numeric pre-release, so only the
// app's baked STALAGMIGHT_PRERELEASE carries the rc.N); a final's is `X.Y.Z`.
// `-rc.N` is a semver PRE-release, so `0.5.2-rc.1` sorts below `0.5.2-rc.2`,
// which sorts below the final `0.5.2`: each candidate, then the final, is
// strictly newer than the build before it.
//
// `--tag` names the GitHub release the artifacts were uploaded to; asset URLs
// are built from it as
// `https://github.com/Stalagmight/Stalagmight/releases/download/<tag>/<file>`.
//
// Each platform's update artifact and its detached `.sig` file (the `.sig`
// file's content becomes the manifest's `signature` field, verbatim) must
// both be present in `--dir`:
//   - linux-x86_64:   *.AppImage        + *.AppImage.sig
//   - windows-x86_64: *-setup.exe       + *-setup.exe.sig  (NOT the MSI)
//   - darwin-aarch64: *.app.tar.gz      + *.app.tar.gz.sig (only when
//                                                            --include-darwin true)
//
// `--verify-signature <file>` is a second mode: it checks `<file>.sig` (what
// `tauri signer sign` writes) over `<file>` against the updater public key
// committed in src-tauri/tauri.conf.json, exactly as the app checks a manifest
// before trusting its version, including that the signature was made for a
// file named like `<file>`. The workflows run it after signing, so a key
// that does not match the committed one fails the job instead of leaving
// every check by a new install failing.
//
// Deterministic key order, so a manifest diff is reviewable: version, notes,
// pub_date, platforms (in the fixed order above). `pub_date` is always "now",
// UTC, RFC 3339 - it stamps when the manifest was generated, not when the
// artifacts were built.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Single-repo tool by design, not a config gap: this script only ever runs
// from this repository's own CI (the release job and the repoint dispatch
// workflow, both guarded separately - the latter on `github.repository`), so
// a hardcoded base is simpler than a flag nothing would ever set differently.
const GITHUB_RELEASE_BASE = 'https://github.com/Stalagmight/Stalagmight/releases/download';

// X.Y.Z, or a candidate's X.Y.Z-rc.N with N from 1 and no leading zero: the
// only two versions the pipeline publishes, matching scripts/release-channel.sh
// (whose classifier is what the workflows pass here). A leading zero is not
// just untidy - semver forbids it, and the updater could not parse it.
const VERSION_RE = /^\d+\.\d+\.\d+(-rc\.[1-9]\d*)?$/;

// vX.Y.Z or vX.Y.Z-rc.N, the same two shapes release-channel.sh classifies as
// publishing and release-tag.sh accepts. Flows unvalidated into a URL path
// segment otherwise, and this script is also exposed as a bare pnpm command
// that a caller could invoke by hand.
const TAG_RE = /^v\d+\.\d+\.\d+(-rc\.[1-9]\d*)?$/;

// Tauri's signer writes the .sig as ONE base64 line wrapping a whole minisign
// signature file, and that base64 line is exactly what the manifest's
// `signature` field must carry (the updater decodes it, then parses
// minisign). So a valid .sig is a single base64 line that decodes to an
// "untrusted comment:" header followed by a base64 body line. Checking only
// "non-empty" let a truncated or corrupted .sig through, which ships a
// manifest that fails closed on every client that tries to verify it. The
// check once expected the decoded (plain-text) form instead, which no real
// Tauri .sig has, and so refused the v0.5.0 release's genuine signatures.
//
// The checks below mirror what the client does with the field
// (tauri-plugin-updater's strict STANDARD base64 decode, then
// minisign-verify's `Signature::decode`): canonical base64 at both levels, a
// 74-byte signature line (2-byte algorithm, 8-byte key id, 64-byte
// signature), a "trusted comment: " line, and a 64-byte global signature.
const MINISIGN_COMMENT_RE = /^untrusted comment:/;
const TRUSTED_COMMENT_PREFIX = 'trusted comment: ';
const BASE64_LINE_RE = /^[A-Za-z0-9+/]+=*$/;
const SIGNATURE_LINE_BYTES = 74;
const GLOBAL_SIGNATURE_BYTES = 64;
const SIGNATURE_ALGORITHMS = new Set(['Ed', 'ED']);

// Decodes `s` only if it is canonical base64 (what a strict decoder accepts):
// Node's decoder silently tolerates bad padding and truncation, so round-trip
// it and refuse anything that does not come back byte-for-byte.
function strictBase64(s) {
  if (!BASE64_LINE_RE.test(s)) return null;
  const bytes = Buffer.from(s, 'base64');
  return bytes.toString('base64') === s ? bytes : null;
}

// Parses a Tauri .sig (see the shape notes above), throwing a message naming
// `what` and `where_` for the first thing wrong with it.
function parseTauriSignature(sig, what, where_) {
  const outer = strictBase64(sig);
  if (outer === null) {
    throw new Error(`${what} is not a single base64 line (Tauri's .sig format): ${where_}`);
  }
  const notMinisign = (why) =>
    new Error(`${what} does not decode to a minisign signature (${why}): ${where_}`);
  const lines = outer.toString('utf8').split('\n');
  if (!MINISIGN_COMMENT_RE.test(lines[0] ?? '')) {
    throw notMinisign('missing "untrusted comment:" header');
  }
  const signature = strictBase64((lines[1] ?? '').trim());
  if (signature === null) {
    throw notMinisign('second line is not base64');
  }
  if (
    signature.length !== SIGNATURE_LINE_BYTES ||
    !SIGNATURE_ALGORITHMS.has(signature.subarray(0, 2).toString('latin1'))
  ) {
    throw notMinisign(`second line is not a ${SIGNATURE_LINE_BYTES}-byte Ed25519 signature`);
  }
  if (!(lines[2] ?? '').startsWith(TRUSTED_COMMENT_PREFIX)) {
    throw notMinisign('missing "trusted comment:" line');
  }
  const global = strictBase64((lines[3] ?? '').trim());
  if (global === null || global.length !== GLOBAL_SIGNATURE_BYTES) {
    throw notMinisign(`fourth line is not a ${GLOBAL_SIGNATURE_BYTES}-byte global signature`);
  }
  return {
    algorithm: signature.subarray(0, 2).toString('latin1'),
    keyId: signature.subarray(2, 10),
    signature: signature.subarray(10),
    trustedComment: lines[2].slice(TRUSTED_COMMENT_PREFIX.length),
    global,
  };
}

// A minisign public key line: "Ed", an 8-byte key id, the 32-byte key.
const PUBLIC_KEY_BYTES = 42;

// Verifies `data` against a Tauri .sig and the base64 public key from
// `plugins.updater.pubkey`, the same checks minisign-verify makes in the app:
// the key ids match, the prehashed signature ("ED", over BLAKE2b-512 of the
// data) holds, and the global signature over signature + trusted comment
// holds. Only "ED" is accepted, as the app refuses the legacy algorithm for a
// manifest. The trusted comment must name `fileName` (`file:<fileName>`, as
// Tauri's signer writes it), since the app refuses a signature made for
// another track's file. Throws naming the first failure.
export function verifySignature(data, sig, pubkey, fileName) {
  const parsed = parseTauriSignature(sig.trim(), 'the signature', 'given text');
  const keyText = strictBase64(pubkey.trim());
  const keyLine =
    keyText === null ? null : strictBase64((keyText.toString('utf8').split('\n')[1] ?? '').trim());
  if (
    keyLine === null ||
    keyLine.length !== PUBLIC_KEY_BYTES ||
    keyLine.subarray(0, 2).toString('latin1') !== 'Ed'
  ) {
    throw new Error('the public key is not a base64 minisign Ed25519 public key');
  }
  if (parsed.algorithm !== 'ED') {
    throw new Error(
      `the signature uses algorithm "${parsed.algorithm}", not the prehashed "ED" Tauri's signer writes`,
    );
  }
  if (!parsed.trustedComment.split('\t').includes(`file:${fileName}`)) {
    throw new Error(
      `the signature was made for another file than ${fileName} (${parsed.trustedComment})`,
    );
  }
  if (!parsed.keyId.equals(keyLine.subarray(2, 10))) {
    throw new Error('the signature was made by a different key than the committed public key');
  }
  const key = crypto.createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: keyLine.subarray(10).toString('base64url') },
    format: 'jwk',
  });
  const digest = crypto.createHash('blake2b512').update(data).digest();
  if (!crypto.verify(null, digest, key, parsed.signature)) {
    throw new Error('the signature does not match the data');
  }
  const signedComment = Buffer.concat([
    parsed.signature,
    Buffer.from(parsed.trustedComment, 'utf8'),
  ]);
  if (!crypto.verify(null, signedComment, key, parsed.global)) {
    throw new Error('the trusted comment does not match its global signature');
  }
}

// The committed updater public key, as the app embeds it.
export function committedPubkey(confPath = path.join(REPO_ROOT, 'src-tauri', 'tauri.conf.json')) {
  const conf = JSON.parse(fs.readFileSync(confPath, 'utf8'));
  const key = conf?.plugins?.updater?.pubkey;
  if (typeof key !== 'string' || key.trim() === '') {
    throw new Error(`no plugins.updater.pubkey in ${confPath}`);
  }
  return key;
}

// Order here is the order platforms appear in the emitted manifest.
const PLATFORMS = [
  { key: 'linux-x86_64', label: 'Linux', artifactRe: /\.AppImage$/, required: true },
  { key: 'windows-x86_64', label: 'Windows', artifactRe: /-setup\.exe$/, required: true },
  { key: 'darwin-aarch64', label: 'macOS', artifactRe: /\.app\.tar\.gz$/, required: false },
];

export function parseArgs(argv) {
  const getFlag = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const version = getFlag('--version');
  const tag = getFlag('--tag');
  const dir = getFlag('--dir');
  const notes = getFlag('--notes');
  const notesFile = getFlag('--notes-file');
  const out = getFlag('--out');
  const includeDarwinRaw = getFlag('--include-darwin') ?? 'false';

  const missing = [];
  if (!version) missing.push('--version');
  if (!tag) missing.push('--tag');
  if (!dir) missing.push('--dir');
  if (!out) missing.push('--out');
  if (missing.length > 0) {
    throw new Error(`missing required flag(s): ${missing.join(', ')}`);
  }
  if (notes !== undefined && notesFile !== undefined) {
    throw new Error('--notes and --notes-file are mutually exclusive');
  }
  if (includeDarwinRaw !== 'true' && includeDarwinRaw !== 'false') {
    throw new Error(`--include-darwin must be "true" or "false", got "${includeDarwinRaw}"`);
  }
  return { version, tag, dir, notes, notesFile, out, includeDarwin: includeDarwinRaw === 'true' };
}

function findOne(dir, re, label) {
  const entries = fs.readdirSync(dir).filter((f) => re.test(f));
  if (entries.length > 1) {
    throw new Error(`multiple ${label} update artifacts matched in ${dir}: ${entries.join(', ')}`);
  }
  return entries[0];
}

function readSig(dir, artifactFile, label) {
  const sigFile = `${artifactFile}.sig`;
  const sigPath = path.join(dir, sigFile);
  if (!fs.existsSync(sigPath)) {
    throw new Error(`missing ${label} update signature: ${sigFile} (expected alongside ${artifactFile} in ${dir})`);
  }
  const sig = fs.readFileSync(sigPath, 'utf8').trim();
  if (sig.length === 0) {
    throw new Error(`${label} update signature is empty: ${sigPath}`);
  }
  parseTauriSignature(sig, `${label} update signature`, sigPath);
  return sig;
}

// Pure: builds the manifest object from already-resolved inputs. Takes real
// filesystem reads on `dir` (artifact discovery + sig content), but nothing
// else - no writes, no network. `notes` is the already-resolved string (the
// CLI layer resolves --notes vs --notes-file before calling this).
export function buildManifest({ version, tag, dir, notes, includeDarwin }) {
  if (!VERSION_RE.test(version)) {
    throw new Error(`--version "${version}" is not a valid version (expected X.Y.Z or X.Y.Z-rc.N)`);
  }
  if (!TAG_RE.test(tag)) {
    throw new Error(`--tag "${tag}" is not a valid release tag (expected vX.Y.Z or vX.Y.Z-rc.N)`);
  }

  const platforms = {};
  for (const plat of PLATFORMS) {
    if (plat.key === 'darwin-aarch64' && !includeDarwin) continue;
    const artifact = findOne(dir, plat.artifactRe, plat.label);
    if (!artifact) {
      throw new Error(`no ${plat.label} update artifact found in ${dir} (expected to match ${plat.artifactRe})`);
    }
    const signature = readSig(dir, artifact, plat.label);
    // encodeURIComponent leaves '.', '-', '_' and alphanumerics untouched, so
    // the underscore-separated bundler names round-trip unchanged; it only
    // bites on the characters that would actually break a URL.
    const url = `${GITHUB_RELEASE_BASE}/${tag}/${encodeURIComponent(artifact)}`;
    platforms[plat.key] = { url, signature };
  }

  return {
    version,
    notes: notes ?? '',
    pub_date: new Date().toISOString(),
    platforms,
  };
}

function resolveNotes(opts) {
  if (opts.notesFile === undefined) return opts.notes;
  try {
    return fs.readFileSync(opts.notesFile, 'utf8');
  } catch (e) {
    throw new Error(`could not read --notes-file "${opts.notesFile}": ${e.message}`);
  }
}

function verifyMain(file) {
  try {
    const sigPath = `${file}.sig`;
    if (!fs.existsSync(sigPath)) throw new Error(`no signature next to it (${sigPath})`);
    verifySignature(
      fs.readFileSync(file),
      fs.readFileSync(sigPath, 'utf8'),
      committedPubkey(),
      path.basename(file),
    );
  } catch (e) {
    console.error(`Error: ${file}: ${e.message}`);
    process.exit(1);
  }
  console.log(`${file}: signature verifies against the committed updater public key`);
}

function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === '--verify-signature') {
    if (argv.length !== 2) {
      console.error('Usage: node scripts/gen-updater-manifest.mjs --verify-signature <file>');
      process.exit(1);
    }
    verifyMain(argv[1]);
    return;
  }
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(`Error: ${e.message}`);
    console.error(
      'Usage: node scripts/gen-updater-manifest.mjs --version <semver> --tag <tag> --dir <dir> ' +
        '(--notes <string>|--notes-file <path>) --out <path> [--include-darwin <true|false>]',
    );
    process.exit(1);
  }

  let manifest;
  try {
    const notes = resolveNotes(opts);
    manifest = buildManifest({ ...opts, notes });
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }

  fs.writeFileSync(opts.out, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(
    `wrote ${opts.out}: version ${manifest.version}, ${Object.keys(manifest.platforms).length} platform(s)`,
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
