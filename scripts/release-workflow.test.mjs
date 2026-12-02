import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    bumpManifest,
    nextVersion,
    releaseChangelog,
    releaseNotes,
    validateArtifact,
    waitForPublication,
} from './release-workflow.mjs';

const changelog = `# Changelog

Intro text.

## [Unreleased]

### Fixed

- A fix.

## [0.2.0] - 2026-10-27

### Added

- A feature.

[Unreleased]: https://github.com/colscoding/cycling-ble/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/colscoding/cycling-ble/compare/v0.1.4...v0.2.0
`;

test('versions bump by semver increment', () => {
    assert.equal(nextVersion('0.2.0', 'patch'), '0.2.1');
    assert.equal(nextVersion('0.2.9', 'minor'), '0.3.0');
    assert.equal(nextVersion('0.2.9', 'major'), '1.0.0');
    assert.equal(nextVersion('1.9.9', 'major'), '2.0.0');
    assert.throws(() => nextVersion('0.2.0', 'premajor'), /Unknown version bump/);
    assert.throws(() => nextVersion('1.0.0-beta.1', 'patch'), /plain major\.minor\.patch/);
});

test('the manifest keeps its key order and formatting when bumped', () => {
    const text = JSON.stringify({ name: 'cycling-ble', version: '0.2.0', type: 'module' }, null, 4) + '\n';
    const bumped = bumpManifest(text, 'minor');
    assert.equal(bumped.previous, '0.2.0');
    assert.equal(bumped.version, '0.3.0');
    assert.equal(bumped.text, text.replace('0.2.0', '0.3.0'));
});

test('the changelog moves unreleased changes under the new version and updates comparison links', () => {
    const released = releaseChangelog(changelog, '0.2.0', '0.2.1', '2026-11-03');
    assert.match(
        released,
        /## \[Unreleased\]\n\n## \[0\.2\.1\] - 2026-11-03\n\n### Fixed\n\n- A fix\.\n\n## \[0\.2\.0\]/
    );
    assert.match(
        released,
        /^\[Unreleased\]: https:\/\/github\.com\/colscoding\/cycling-ble\/compare\/v0\.2\.1\.\.\.HEAD\n\[0\.2\.1\]: https:\/\/github\.com\/colscoding\/cycling-ble\/compare\/v0\.2\.0\.\.\.v0\.2\.1\n\[0\.2\.0\]:/m
    );
    assert.equal(releaseNotes(released, '0.2.1'), '### Fixed\n\n- A fix.\n');
    assert.equal(releaseNotes(released, '0.2.0'), '### Added\n\n- A feature.\n');
});

test('the changelog refuses an empty, already released, or unlinked release', () => {
    const empty = changelog.replace('### Fixed\n\n- A fix.\n\n', '### Fixed\n\n');
    assert.throws(() => releaseChangelog(empty, '0.2.0', '0.2.1', '2026-11-03'), /Unreleased section .* is empty/);
    assert.throws(() => releaseChangelog(changelog, '0.1.4', '0.2.0', '2026-11-03'), /already has a section/);
    assert.throws(() => releaseChangelog(changelog, '0.1.9', '0.2.1', '2026-11-03'), /compare\/v0\.1\.9\.\.\.HEAD/);
    assert.throws(() => releaseChangelog('# Changelog\n', '0.2.0', '0.2.1', '2026-11-03'), /no "## \[Unreleased\]"/);
    assert.throws(() => releaseNotes(changelog, '0.9.0'), /no section for 0\.9\.0/);
});

const artifact = () => ({
    name: 'cycling-ble',
    version: '0.1.3',
    integrity: 'sha512-example',
    files: ['dist/index.js', 'dist/index.d.ts', 'src/connect.ts', 'README.md', 'LICENSE', 'package.json'].map(
        (path) => ({ path })
    ),
});

test('the packed package must be complete and match the release', () => {
    assert.doesNotThrow(() => validateArtifact(artifact(), '0.1.3'));
    assert.throws(() => validateArtifact(artifact(), '0.1.4'), /version/);
    assert.throws(() => validateArtifact({ ...artifact(), files: [] }, '0.1.3'), /missing/);
    assert.throws(() => validateArtifact({ ...artifact(), integrity: '' }, '0.1.3'), /integrity/);
    assert.throws(() => validateArtifact({ ...artifact(), integrity: undefined }, '0.1.3'), /integrity/);
});

test('the packed package must not carry credentials or unexpected files', () => {
    for (const path of ['.env', '.npmrc', 'src/.env.local', 'dist/.npmrc', 'scripts/release-workflow.mjs']) {
        const unsafe = artifact();
        unsafe.files.push({ path });
        assert.throws(() => validateArtifact(unsafe, '0.1.3'), /unexpected files or credential files/);
    }
});

test('publication verification waits for npm to process the release, and never accepts another tarball', async () => {
    let reads = 0;
    await waitForPublication(async () => (++reads === 3 ? 'sha512-expected' : null), 'sha512-expected', {
        attempts: 3,
        intervalMs: 0,
    });
    assert.equal(reads, 3);
    await assert.rejects(
        () => waitForPublication(async () => null, 'sha512-expected', { attempts: 1 }),
        /still processing.*re-run the failed publish job/
    );
    await assert.rejects(
        () => waitForPublication(async () => 'sha512-other', 'sha512-expected', { attempts: 1 }),
        /does not match/
    );
});
