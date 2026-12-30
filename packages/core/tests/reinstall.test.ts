import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CatalogEntry, InstallJob, ReinstallOutdated } from '@rhapsode/contract';

import { CORE_VERSION } from '../src/core.version.js';
import type { CommandRunner } from '../src/install/command.runner.js';
import type { PlannedCommand } from '../src/install/install.plan.js';
import { RhapsodeJsonLogger } from '../src/logging/rhapsode.logger.js';
import { CATALOG } from '../src/registry/engines.catalog.js';
import { loadSettings, MANAGED_FILE } from '../src/registry/managed.engines.js';
import { STATE_FILE, StateStore } from '../src/state/state.store.js';
import { buildServer } from '../src/server.js';
import type { RhapsodeConfig } from '../src/config.js';

/** What the server recorded, read through a second handle as a person inspecting the box would. */
function recordedIn(dir: string): { engines: Record<string, unknown> } {
    const store = StateStore.open(join(dir, STATE_FILE));
    try {
        return { engines: Object.fromEntries(store.engines()) };
    } finally {
        store.close();
    }
}

const silent = () => new RhapsodeJsonLogger('error', () => {});

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../../..');

/** A warm starts a real worker, which needs a unix socket the sandbox may refuse. */
const canBindUnixSockets = await (async () => {
    const directory = mkdtempSync(join(tmpdir(), 'rh-probe-'));
    try {
        const server = createServer();
        await new Promise<void>((fulfil, fail) => {
            server.once('error', fail);
            server.listen(join(directory, 'p.sock'), fulfil);
        });
        await new Promise<void>(fulfil => server.close(() => fulfil()));
        return true;
    } catch {
        return false;
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
})();

/** Where a venv keeps `rhapsode-worker`'s metadata, which is all `workerVersion` reads. § 9. */
function writeWorkerVersion(venv: string, version: string): void {
    mkdirSync(join(venv, 'lib', 'python3.12', 'site-packages', `rhapsode_worker-${version}.dist-info`), { recursive: true });
}

/**
 * A runner that builds a venv with `rhapsode-worker` at `options.version` in it, so a test can make
 * an engine that an upgrade left behind and then reinstall it at this core's version.
 */
function fakeRunner(options: { version: string; failAt?: PlannedCommand['step']; hold?: Promise<void>; python?: string }) {
    const ran: PlannedCommand[] = [];
    const runner: CommandRunner = async command => {
        ran.push(command);
        await options.hold;
        if (command.step === options.failAt) throw new Error('pip exited 1: ERROR: No matching distribution found for rhapsode-worker');
        if (command.step === 'venv') {
            const venv = command.args.at(-1)!;
            mkdirSync(join(venv, 'bin'), { recursive: true });
            writeWorkerVersion(venv, options.version);
            if (options.python !== undefined) {
                writeFileSync(join(venv, 'bin', 'python'), `#!/bin/sh\nexec '${options.python}' "$@"\n`);
                chmodSync(join(venv, 'bin', 'python'), 0o755);
            }
        }
    };
    return { runner, ran };
}

describe('reinstalling an engine', () => {
    let dir: string;
    let venvDir: string;
    let running: Awaited<ReturnType<typeof buildServer>> | undefined;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'rh-reinstall-'));
        venvDir = join(dir, 'venvs');
    });

    afterEach(async () => {
        await running?.app.close();
        running = undefined;
        rmSync(dir, { recursive: true, force: true });
    });

    async function start(runner: CommandRunner, operator: RhapsodeConfig = {}) {
        const configPath = join(dir, 'rhapsode.config.json');
        if (Object.keys(operator).length > 0) writeFileSync(configPath, JSON.stringify(operator));
        const { settings, managed } = await loadSettings(configPath);
        const builder = await buildServer({ ...settings, workers: { socketDir: join(dir, 's') }, install: { venvDir } }, silent(), {
            managed,
            runner,
        });
        running = builder;
        await builder.app.ready();
        return builder.app;
    }

    type App = Awaited<ReturnType<typeof start>>;

    async function settled(app: App, id: string): Promise<InstallJob> {
        // Thirty seconds, polled every 10ms so a fake runner's job still returns at once. Two seconds
        // was enough for the fake runner and not for the real compiling worker, which loads twice
        // during a reinstall: on a CI runner that took 3.3s and failed the 0.1.26 release pull request.
        for (let attempt = 0; attempt < 3000; attempt += 1) {
            const job = InstallJob.parse((await app.inject({ method: 'GET', url: `/installs/${id}` })).json());
            if (job.state === 'succeeded' || job.state === 'failed') return job;
            await new Promise(fulfil => setTimeout(fulfil, 10));
        }
        throw new Error(`job ${id} never settled`);
    }

    const post = (app: App, url: string) => app.inject({ method: 'POST', url });
    const catalogEntry = async (app: App, id: string) =>
        ((await app.inject({ method: 'GET', url: '/catalog' })).json() as CatalogEntry[]).find(entry => entry.id === id);
    const managedEntry = (id: string) => recordedIn(dir).engines[id];

    /** Install `id` with a worker from an older release, as an upgraded box has it. */
    async function installStale(app: App, options: { version: string }, id = 'tone', query = '') {
        const job = await settled(app, (await post(app, `/engines/${id}/install${query}`)).json().id);
        expect(job.state).toBe('succeeded');
        options.version = CORE_VERSION;
    }

    it('rebuilds an engine an upgrade left behind in its other slot, and swaps it in', async () => {
        const options = { version: '0.0.1' };
        const { runner, ran } = fakeRunner(options);
        const app = await start(runner);
        await installStale(app, options);
        expect(await catalogEntry(app, 'tone')).toMatchObject({ workerVersion: '0.0.1', outdated: true });

        const accepted = await post(app, '/engines/tone/reinstall');
        expect(accepted.statusCode).toBe(202);
        const job = await settled(app, accepted.json().id);

        expect(job).toMatchObject({ state: 'succeeded', kind: 'reinstall', step: 'register', engine: 'tone' });
        expect(ran.slice(4).map(command => command.step)).toEqual(['venv', 'packages', 'packages', 'verify']);
        expect(ran[4]?.args.at(-1)).toBe(join(venvDir, 'tone.alt'));
        expect(managedEntry('tone')).toEqual({ venv: join(venvDir, 'tone.alt') });
        expect(existsSync(join(venvDir, 'tone'))).toBe(false);
        expect(await catalogEntry(app, 'tone')).toMatchObject({ installed: 'yes', workerVersion: CORE_VERSION, outdated: false });
    });

    it.skipIf(!canBindUnixSockets)('warms again what the install warmed, once the new virtualenv is in', { timeout: 60_000 }, async () => {
        // The SDK's compiling test engine, posing as tone, logging each fetch, load and unload. § 8.
        const python = join(dir, 'compiling-python');
        const environment = `PYTHONPATH='${join(REPO, 'python/rhapsode-worker/tests')}' RHAPSODE_TEST_PROGRESS='${join(dir, 'progress')}'`;
        writeFileSync(python, `#!/bin/sh\nexport ${environment}\nexec '${join(REPO, 'python/.venv/bin/python')}' -m engines.compiling\n`);
        chmodSync(python, 0o755);
        const options = { version: '0.0.1', python };
        const app = await start(fakeRunner(options).runner);
        await installStale(app, options, 'tone', '?pull=compiled');
        expect(managedEntry('tone')).toMatchObject({ warmed: ['compiled'] });

        const job = await settled(app, (await post(app, '/engines/tone/reinstall')).json().id);

        expect(job.error).toBeUndefined();
        expect(job).toMatchObject({ state: 'succeeded', kind: 'reinstall', step: 'warm' });
        expect(readFileSync(join(dir, 'progress'), 'utf8')).toBe('fetched compiled\nloaded compiled\nunloaded\nloaded compiled\nunloaded\n');
        expect(managedEntry('tone')).toEqual({ venv: join(venvDir, 'tone.alt'), warmed: ['compiled'] });
    });

    it('keeps a keep-alive set through /settings, which what the install recorded does not carry', async () => {
        // Built from the install's record alone, the new entry dropped it until the next start,
        // while GET /settings went on saying it was set. § 10.
        const options = { version: '0.0.1' };
        const app = await start(fakeRunner(options).runner);
        await installStale(app, options);
        const patched = await app.inject({
            method: 'PATCH',
            url: '/settings',
            payload: { engines: { tone: { keepAliveSeconds: 45 } } },
            headers: { 'content-type': 'application/json' },
        });
        expect(patched.statusCode).toBe(200);

        expect((await settled(app, (await post(app, '/engines/tone/reinstall')).json().id)).state).toBe('succeeded');

        expect((await app.inject({ method: 'GET', url: '/settings' })).json().values.engines).toEqual({ tone: { keepAliveSeconds: 45 } });
        expect(managedEntry('tone')).not.toHaveProperty('keepAliveSeconds');
    });

    it('flips back to the first slot on the next reinstall, so there are never more than two', async () => {
        const options = { version: '0.0.1' };
        const app = await start(fakeRunner(options).runner);
        await installStale(app, options);

        await settled(app, (await post(app, '/engines/tone/reinstall')).json().id);
        await settled(app, (await post(app, '/engines/tone/reinstall')).json().id);

        expect(managedEntry('tone').venv).toBe(join(venvDir, 'tone'));
        expect(existsSync(join(venvDir, 'tone.alt'))).toBe(false);
    });

    it('keeps the engine working from its old virtualenv while it builds, and says installed throughout', async () => {
        const options: { version: string; hold?: Promise<void> } = { version: '0.0.1' };
        const app = await start(fakeRunner(options).runner);
        await installStale(app, options);

        let release!: () => void;
        options.hold = new Promise<void>(fulfil => (release = fulfil));
        const job = (await post(app, '/engines/tone/reinstall')).json();

        expect(await catalogEntry(app, 'tone')).toMatchObject({ installed: 'yes', workerVersion: '0.0.1' });
        expect((await app.inject({ method: 'GET', url: '/engines' })).json()[0]).toMatchObject({ id: 'tone', workerVersion: '0.0.1' });
        release();
        expect((await settled(app, job.id)).state).toBe('succeeded');
    });

    it('changes nothing when the build fails, and the next attempt clears what it left', async () => {
        const options: { version: string; failAt?: PlannedCommand['step'] } = { version: '0.0.1' };
        const app = await start(fakeRunner(options).runner);
        await installStale(app, options);

        options.failAt = 'packages';
        const failed = await settled(app, (await post(app, '/engines/tone/reinstall')).json().id);
        expect(failed).toMatchObject({ state: 'failed', step: 'packages' });
        expect(managedEntry('tone').venv).toBe(join(venvDir, 'tone'));
        expect(existsSync(join(venvDir, 'tone'))).toBe(true);
        expect(await catalogEntry(app, 'tone')).toMatchObject({ workerVersion: '0.0.1', outdated: true });

        options.failAt = undefined;
        expect((await settled(app, (await post(app, '/engines/tone/reinstall')).json().id)).state).toBe('succeeded');
        expect(await catalogEntry(app, 'tone')).toMatchObject({ outdated: false });
    });

    it('refuses an engine that is not installed, or is not in the catalog', async () => {
        const app = await start(fakeRunner({ version: CORE_VERSION }).runner);

        for (const id of ['tone', 'nonesuch']) {
            const refused = await post(app, `/engines/${id}/reinstall`);
            expect(refused.statusCode, id).toBe(404);
            expect(refused.json().error.code, id).toBe('unknown_engine');
        }
    });

    it('refuses an engine the operator configured, which is theirs to rebuild', async () => {
        const app = await start(fakeRunner({ version: CORE_VERSION }).runner, { engines: { tone: { venv: '/somewhere/else' } } });

        const refused = await post(app, '/engines/tone/reinstall');
        expect(refused.statusCode).toBe(409);
        expect(refused.json().error.message).toMatch(/operator's config file/);
    });

    it('refuses an engine with a job already queued or running', async () => {
        const options: { version: string; hold?: Promise<void> } = { version: '0.0.1' };
        const app = await start(fakeRunner(options).runner);
        await installStale(app, options);

        let release!: () => void;
        options.hold = new Promise<void>(fulfil => (release = fulfil));
        const first = (await post(app, '/engines/tone/reinstall')).json();
        const second = await post(app, '/engines/tone/reinstall');

        expect(second.statusCode).toBe(409);
        expect(second.json().error.message).toContain(first.id);
        release();
        await settled(app, first.id);
    });

    it('refuses a remote caller, as every management route does', async () => {
        const app = await start(fakeRunner({ version: CORE_VERSION }).runner);
        const refused = await app.inject({ method: 'POST', url: '/engines/tone/reinstall', remoteAddress: '10.0.0.5' });

        expect(refused.statusCode).toBe(403);
    });

    describe('update.reinstallOutdated', () => {
        const restart = async (operator: RhapsodeConfig) => {
            await running?.app.close();
            return start(fakeRunner({ version: CORE_VERSION }).runner, operator);
        };
        const jobs = async (app: App) => InstallJob.array().parse((await app.inject({ method: 'GET', url: '/installs' })).json());

        it('reinstalls every engine behind this core when the server starts', async () => {
            const options = { version: '0.0.1' };
            await installStale(await start(fakeRunner(options).runner), options);

            const app = await restart({ update: { reinstallOutdated: true } });

            const queued = await jobs(app);
            expect(queued.map(job => [job.engine, job.kind])).toEqual([['tone', 'reinstall']]);
            expect((await settled(app, queued[0]!.id)).state).toBe('succeeded');
            expect(await catalogEntry(app, 'tone')).toMatchObject({ workerVersion: CORE_VERSION, outdated: false });
        });

        it('leaves an engine behind until somebody asks, while it is off as it is by default', async () => {
            const options = { version: '0.0.1' };
            await installStale(await start(fakeRunner(options).runner), options);

            const app = await restart({});

            expect(await jobs(app)).toEqual([]);
            expect(await catalogEntry(app, 'tone')).toMatchObject({ outdated: true });
        });
    });

    describe('POST /installs/outdated', () => {
        const outdated = async (app: App) => {
            const response = await post(app, '/installs/outdated');
            expect(response.statusCode).toBe(202);
            return ReinstallOutdated.parse(response.json());
        };

        it('answers with nothing to do when nothing is behind, which is a success', async () => {
            const app = await start(fakeRunner({ version: CORE_VERSION }).runner);
            await settled(app, (await post(app, '/engines/tone/install')).json().id);

            expect(await outdated(app)).toEqual({ jobs: [], skipped: [] });
        });

        it('reinstalls every outdated engine it installed, one at a time, in id order', async () => {
            const options = { version: '0.0.1' };
            const app = await start(fakeRunner(options).runner);
            await settled(app, (await post(app, '/engines/tone/install')).json().id);
            await settled(app, (await post(app, '/engines/chatterbox/install')).json().id);
            options.version = CORE_VERSION;

            const answer = await outdated(app);
            expect(answer.jobs.map(job => [job.engine, job.kind])).toEqual([
                ['chatterbox', 'reinstall'],
                ['tone', 'reinstall'],
            ]);
            expect(answer.skipped).toEqual([]);
            for (const job of answer.jobs) expect((await settled(app, job.id)).state).toBe('succeeded');

            expect(await outdated(app)).toEqual({ jobs: [], skipped: [] });
        });

        it('leaves out an engine that is current and one the operator configured', async () => {
            const stale = join(dir, 'elsewhere', 'kokoro');
            writeWorkerVersion(stale, '0.0.1');
            const app = await start(fakeRunner({ version: CORE_VERSION }).runner, { engines: { kokoro: { venv: stale } } });
            await settled(app, (await post(app, '/engines/tone/install')).json().id);

            expect(await catalogEntry(app, 'kokoro')).toMatchObject({ outdated: true, managed: false });
            expect(await outdated(app)).toEqual({ jobs: [], skipped: [] });
        });

        it('skips an engine that already has a job, and says so', async () => {
            const options: { version: string; hold?: Promise<void> } = { version: '0.0.1' };
            const app = await start(fakeRunner(options).runner);
            await installStale(app, options);

            let release!: () => void;
            options.hold = new Promise<void>(fulfil => (release = fulfil));
            const running = (await post(app, '/engines/tone/reinstall')).json();

            expect(await outdated(app)).toEqual({ jobs: [], skipped: [{ engine: 'tone', reason: 'busy' }] });
            release();
            await settled(app, running.id);
        });

        it('refuses a remote caller', async () => {
            const app = await start(fakeRunner({ version: CORE_VERSION }).runner);
            expect((await app.inject({ method: 'POST', url: '/installs/outdated', remoteAddress: '10.0.0.5' })).statusCode).toBe(403);
        });
    });

    describe('a weights licence that may not be used commercially', () => {
        beforeEach(() => {
            CATALOG.research = {
                ...CATALOG.tone!,
                displayName: 'Research',
                license: { code: 'MIT', weights: 'CC-BY-NC-4.0', weightsCommercialUse: false },
            };
        });
        afterEach(() => {
            delete CATALOG.research;
        });

        it('asks nothing again while the catalog names the licence that was accepted', async () => {
            const options = { version: '0.0.1' };
            const app = await start(fakeRunner(options).runner);
            await installStale(app, options, 'research', '?accept=CC-BY-NC-4.0');

            const accepted = await post(app, '/engines/research/reinstall');
            expect(accepted.statusCode).toBe(202);
            expect((await settled(app, accepted.json().id)).state).toBe('succeeded');
            expect(managedEntry('research').accepted).toBe('CC-BY-NC-4.0');
        });

        it('asks again when an upgrade relicensed the weights, and records the new acceptance', async () => {
            const options = { version: '0.0.1' };
            const app = await start(fakeRunner(options).runner);
            await installStale(app, options, 'research', '?accept=CC-BY-NC-4.0');
            CATALOG.research!.license = { code: 'MIT', weights: 'CC-BY-NC-SA-4.0', weightsCommercialUse: false };

            const refused = await post(app, '/engines/research/reinstall');
            expect(refused.statusCode).toBe(400);
            expect(refused.json().error).toMatchObject({ code: 'bad_request', acceptLicense: 'CC-BY-NC-SA-4.0' });
            // What a wizard from before the field looks for.
            expect(refused.json().error.message).toContain('?accept=CC-BY-NC-SA-4.0');

            const accepted = await post(app, '/engines/research/reinstall?accept=CC-BY-NC-SA-4.0');
            expect((await settled(app, accepted.json().id)).state).toBe('succeeded');
            expect(managedEntry('research').accepted).toBe('CC-BY-NC-SA-4.0');
        });

        it('asks when one commercial licence replaced another, and a reinstall of everything leaves it for that', async () => {
            CATALOG.research!.license = { code: 'MIT', weights: 'MIT', weightsCommercialUse: true };
            const options = { version: '0.0.1' };
            const app = await start(fakeRunner(options).runner);
            await installStale(app, options, 'research', '?accept=MIT');
            CATALOG.research!.license = { code: 'MIT', weights: 'Apache-2.0', weightsCommercialUse: true };

            const all = ReinstallOutdated.parse((await post(app, '/installs/outdated')).json());
            expect(all).toEqual({ jobs: [], skipped: [{ engine: 'research', reason: 'licence' }] });

            const refused = await post(app, '/engines/research/reinstall');
            expect(refused.statusCode).toBe(400);
            expect(refused.json().error).toMatchObject({ code: 'bad_request', acceptLicense: 'Apache-2.0' });

            const accepted = await post(app, '/engines/research/reinstall?accept=Apache-2.0');
            expect((await settled(app, accepted.json().id)).state).toBe('succeeded');
            expect(managedEntry('research').accepted).toBe('Apache-2.0');
        });

        it('asks nothing of commercial weights installed with no acceptance recorded', async () => {
            CATALOG.research!.license = { code: 'MIT', weights: 'Apache-2.0', weightsCommercialUse: true };
            const options = { version: '0.0.1' };
            const app = await start(fakeRunner(options).runner);
            await installStale(app, options, 'research', '');

            expect((await post(app, '/engines/research/reinstall')).statusCode).toBe(202);
        });

        it('asks for an engine installed by a core that recorded no acceptance', async () => {
            const venv = join(venvDir, 'research');
            writeWorkerVersion(venv, '0.0.1');
            writeFileSync(join(dir, MANAGED_FILE), JSON.stringify({ engines: { research: { venv } } }));
            const app = await start(fakeRunner({ version: CORE_VERSION }).runner);

            expect((await post(app, '/engines/research/reinstall')).statusCode).toBe(400);
            expect((await post(app, '/engines/research/reinstall?accept=CC-BY-NC-4.0')).statusCode).toBe(202);
        });

        it('is skipped by a reinstall of everything, which has nobody to ask', async () => {
            const venv = join(venvDir, 'research');
            writeWorkerVersion(venv, '0.0.1');
            writeFileSync(join(dir, MANAGED_FILE), JSON.stringify({ engines: { research: { venv } } }));
            const app = await start(fakeRunner({ version: CORE_VERSION }).runner);

            const answer = ReinstallOutdated.parse((await post(app, '/installs/outdated')).json());
            expect(answer).toEqual({ jobs: [], skipped: [{ engine: 'research', reason: 'licence' }] });
        });

        it('is reinstalled by a reinstall of everything while what was accepted still covers it', async () => {
            const options = { version: '0.0.1' };
            const app = await start(fakeRunner(options).runner);
            await installStale(app, options, 'research', '?accept=CC-BY-NC-4.0');

            const answer = ReinstallOutdated.parse((await post(app, '/installs/outdated')).json());
            expect(answer.jobs.map(job => job.engine)).toEqual(['research']);
            expect((await settled(app, answer.jobs[0]!.id)).state).toBe('succeeded');
            expect(managedEntry('research').accepted).toBe('CC-BY-NC-4.0');
        });
    });
});
