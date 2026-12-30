import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CommandRunner } from '../src/install/command.runner.js';
import { EngineInstaller } from '../src/install/engine.installer.js';
import type { InstallJobs, JobContext } from '../src/install/install.jobs.js';
import { RhapsodeJsonLogger } from '../src/logging/rhapsode.logger.js';
import { EngineRegistry } from '../src/registry/engine.registry.js';
import type { ManagedEngines } from '../src/registry/managed.engines.js';
import { ResidencyManager } from '../src/residency/residency.manager.js';
import { WorkerRegistry } from '../src/workers/worker.registry.js';

/**
 * A request that arrives while an engine's worker is being stopped for good.
 *
 * The workers are real processes that take half a second to drain, because the window is the drain.
 * They print a handshake and bind nothing, so this runs where Unix sockets do not.
 */
describe('an engine being removed or replaced', () => {
    let dir: string;
    let engines: EngineRegistry;
    let workers: WorkerRegistry;
    let installer: EngineInstaller;
    let job: Promise<void> | undefined;

    const venv = (slot: string) => join(dir, 'venvs', slot);
    const log = () => (existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8').trim().split('\n') : []);

    /** A virtualenv whose interpreter is a worker that logs its slot's name as it starts and drains. */
    function makeVenv(slot: string): void {
        const script = join(dir, `${slot}.mjs`);
        writeFileSync(
            script,
            `import { appendFileSync } from 'node:fs';
            const say = what => appendFileSync(${JSON.stringify(join(dir, 'log'))}, '${slot} ' + what + '\\n');
            process.on('SIGTERM', () => { say('draining'); setTimeout(() => process.exit(0), 500); });
            setInterval(() => {}, 1000);
            say('started');
            console.log(JSON.stringify({ ready: true, contract: 1, engine: 'tone', listen: 'unix:/unused' }));`,
        );
        mkdirSync(join(venv(slot), 'bin'), { recursive: true });
        writeFileSync(join(venv(slot), 'bin', 'python'), `#!/bin/sh\nexec '${process.execPath}' '${script}'\n`);
        chmodSync(join(venv(slot), 'bin', 'python'), 0o755);
    }

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'rh-removal-'));
        const logger = new RhapsodeJsonLogger('error', () => {});
        engines = new EngineRegistry();
        workers = new WorkerRegistry(engines, logger, {
            socketDir: join(dir, 's'),
            startupTimeoutSeconds: 30,
            drainGraceMs: 10_000,
            maxRestarts: 5,
            restartDecaySeconds: 300,
        });
        const residency = new ResidencyManager(workers, engines, logger, { maxResidentModels: 1, evictionWaitSeconds: 30, keepAliveSeconds: -1 });
        const managed = { isManaged: () => true, entry: () => ({ venv: venv('tone') }), record: async () => {}, forget: async () => {} };
        const context = { job: {}, step: () => {}, line: () => {}, signal: new AbortController().signal } as unknown as JobContext;
        const jobs = {
            pending: () => undefined,
            submit: (_kind: string, _id: string, _pull: undefined, work: (context: JobContext) => Promise<void>) => {
                job = work(context);
            },
        };
        const runner: CommandRunner = async command => {
            if (command.step === 'venv') makeVenv('tone.alt');
        };
        installer = new EngineInstaller(
            engines,
            workers,
            residency,
            managed as unknown as ManagedEngines,
            jobs as unknown as InstallJobs,
            { venvDir: join(dir, 'venvs'), python: 'python3', trustedHosts: [] },
            runner,
        );

        makeVenv('tone');
        engines.declare({
            id: 'tone',
            displayName: 'Tone',
            license: { code: 'MIT', weights: 'MIT', weightsCommercialUse: true },
            venv: venv('tone'),
            module: 'rhapsode_engine_tone',
        });
    });

    afterEach(async () => {
        await workers.stopAll();
        rmSync(dir, { recursive: true, force: true });
    });

    const draining = () => vi.waitFor(() => expect(log()).toContain('tone draining'), { timeout: 20_000 });

    it('starts nothing from a virtualenv an uninstall is about to delete', async () => {
        await workers.client('tone');
        const removal = installer.uninstall('tone');
        await draining();

        // As every route does it: `resolve` brings the worker up before it takes any lease.
        await expect(workers.client('tone')).rejects.toMatchObject({ code: 'unknown_engine' });
        await removal;

        expect(log()).toEqual(['tone started', 'tone draining']);
        expect(existsSync(venv('tone'))).toBe(false);
    }, 60_000);

    it('answers from the new virtualenv when a reinstall is swapping it in', async () => {
        await workers.client('tone');
        installer.reinstall('tone');
        await draining();

        await workers.client('tone');
        await job;

        // The old one, started again here, used to keep its handle and outlive the reinstall.
        expect(log()).toEqual(['tone started', 'tone draining', 'tone.alt started']);
        expect(engines.entry('tone')?.venv).toBe(venv('tone.alt'));
    }, 60_000);

    it('refuses a handle in the window, for a caller that cannot wait for it', async () => {
        await workers.client('tone');
        const removal = installer.uninstall('tone');
        await draining();
        expect(() => workers.handle('tone')).toThrow(/being removed or reinstalled/);
        await removal;
        expect(() => workers.handle('tone')).toThrow(/no engine "tone"/);
    }, 60_000);
});
