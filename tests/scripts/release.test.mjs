import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const root = resolve(import.meta.dirname, '../..');

/** Everything release.mjs reads or writes. The real files, so a layout change it cannot handle fails here first. */
const FILES = [
    'scripts/release.mjs',
    'CHANGELOG.md',
    'compose.yaml',
    '.env.example',
    'docs/openapi.yaml',
    'docs/openapi.worker.yaml',
    'packages/contract/src/generated/openapi.document.ts',
    ...['packages/contract', 'packages/sdk', 'packages/core', 'apps/server'].map(dir => `${dir}/package.json`),
    ...readdirSync(join(root, 'python'))
        .filter(name => name.startsWith('rhapsode-') || name === 'conformance')
        .map(name => `python/${name}/pyproject.toml`),
];

// Each test starts a dozen node and git processes, which on a busy machine outlasts vitest's 5 s.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let tree;

const text = path => readFileSync(join(tree, path), 'utf8');
const put = (path, value) => writeFileSync(join(tree, path), value);
const snapshot = () => Object.fromEntries(FILES.map(path => [path, text(path)]));

function git(...args) {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], {
        cwd: tree,
        encoding: 'utf8',
    });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
}

/** Commits whatever the tree holds and returns the commit. */
function commit(message) {
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
}

function release(...args) {
    const result = spawnSync(process.execPath, [join(tree, 'scripts/release.mjs'), ...args], { cwd: tree, encoding: 'utf8' });
    return { ok: result.status === 0, out: result.stdout.trim(), err: result.stderr.trim() };
}

beforeEach(() => {
    tree = mkdtempSync(join(tmpdir(), 'rhapsode-release-'));
    for (const path of FILES) cpSync(join(root, path), join(tree, path));
    cpSync(join(root, '.changeset/config.json'), join(tree, '.changeset/config.json'));
    put('.changeset/one.md', '---\n---\n\nA change.\n');
    git('init', '-q', '-b', 'main');
    commit('start');
});

afterEach(() => rmSync(tree, { recursive: true, force: true }));

/** The version here, moved by `step` in its last part. */
function moved(step) {
    const [major, minor, patch] = release('current').out.split('.').map(Number);
    return `${major}.${minor}.${patch + step}`;
}

describe('release.mjs version', () => {
    it('moves everything to a newer version and folds the changesets in', () => {
        const next = moved(1);
        expect(release('version', next).ok).toBe(true);
        expect(release('check', `v${next}`)).toMatchObject({ ok: true });
        expect(release('notes', next).out).toBe('- A change.');
        expect(release('pending').out).toBe('0');
        expect(text('docs/openapi.yaml')).toContain(`version: ${next}`);
    });

    it('moves the minor line installs are pinned to', () => {
        expect(release('version', '99.1.0').ok).toBe(true);
        expect(text('compose.yaml')).toContain('${RHAPSODE_VERSION:-99.1}');
        expect(text('.env.example')).toMatch(/^RHAPSODE_VERSION=99\.1$/m);
    });

    it.each([
        ['the same version', () => moved(0)],
        ['an older one', () => '0.0.1'],
    ])('refuses %s and changes nothing', (_, version) => {
        const before = snapshot();
        const result = release('version', version());
        expect(result.ok).toBe(false);
        expect(result.err).toContain('is not newer than');
        expect(snapshot()).toEqual(before);
    });

    // As numbers: as text, 0.1.9 is newer than 0.1.30.
    it('compares versions as numbers', () => {
        expect(release('version', '99.0.10').ok).toBe(true);
        put('.changeset/two.md', '---\n---\n\nAnother.\n');
        expect(release('version', '99.0.9').ok).toBe(false);
        expect(release('version', '99.0.11').ok).toBe(true);
    });

    it.each([
        ['packages/core/package.json', /"version":/, '"was":'],
        ['python/rhapsode-worker/pyproject.toml', /^version = /m, 'was = '],
        ['docs/openapi.worker.yaml', /^info:/m, 'about:'],
        ['.env.example', /^RHAPSODE_VERSION=/m, '# RHAPSODE_VERSION='],
    ])('writes nothing when %s is not laid out as expected', (path, pattern, replacement) => {
        const next = moved(1);
        put(path, text(path).replace(pattern, replacement));
        const before = snapshot();
        expect(release('version', next).ok).toBe(false);
        expect(snapshot()).toEqual(before);
        expect(release('pending').out).toBe('1');
    });
});

describe('release.mjs commit', () => {
    function mergeRelease(version) {
        git('switch', '-q', '-c', 'release/next');
        expect(release('version', version).ok).toBe(true);
        commit(`Release ${version}`);
        git('switch', '-q', 'main');
        git('merge', '-q', '--no-ff', '-m', `Merge ${version}`, 'release/next');
        git('branch', '-q', '-D', 'release/next');
        return git('rev-parse', 'HEAD');
    }

    it('is the merge of the release, however much landed after it', () => {
        const merged = mergeRelease(moved(1));
        expect(release('commit').out).toBe(merged);
        // A change to the same file, which is what a dependency bump makes, and one to another.
        put(
            'packages/core/package.json',
            text('packages/core/package.json')
                .replace('"private"', '"was-private"')
                .replace(/\n}\s*$/, ',\n    "x": 1\n}\n'),
        );
        put('.changeset/two.md', '---\n---\n\nAnother.\n');
        commit('later');
        expect(release('commit').out).toBe(merged);
    });

    it('is the newest release, not the one before it', () => {
        mergeRelease(moved(1));
        put('.changeset/two.md', '---\n---\n\nAnother.\n');
        commit('later');
        const second = mergeRelease(moved(1));
        expect(release('commit').out).toBe(second);
    });

    it('is a squashed release too', () => {
        expect(release('version', moved(1)).ok).toBe(true);
        const squashed = commit('Release');
        commit('later');
        expect(release('commit').out).toBe(squashed);
    });
});
