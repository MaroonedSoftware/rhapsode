import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DateTime } from 'luxon';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RhapsodeJsonLogger } from '../src/logging/rhapsode.logger.js';
import type { EngineEntry } from '../src/registry/engine.registry.js';
import type { WorkerClient } from '../src/workers/worker.client.js';
import { LocalWorkerHandle, refuseSharedDirectory, RemoteWorkerHandle, type SupervisorOptions } from '../src/workers/worker.handle.js';

const silent = () => new RhapsodeJsonLogger('error', () => {});

class FakeClient {
    terminated = 0;
    closed = 0;
    refuseTerminate = false;
    /** What a worker does on `/terminate`: drain, then exit. */
    onTerminate: (() => void) | undefined;

    async terminate(): Promise<void> {
        this.terminated += 1;
        if (this.refuseTerminate) throw new Error('the worker did not answer');
        this.onTerminate?.();
    }

    async close(): Promise<void> {
        this.closed += 1;
    }
}

const asClient = (client: FakeClient) => client as unknown as WorkerClient;

class FakeChild extends EventEmitter {
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;
    readonly signals: NodeJS.Signals[] = [];
    /** A worker wedged past answering, to prove the SIGKILL backstop still lands. */
    ignoreTerm = false;

    kill(signal: NodeJS.Signals): boolean {
        this.signals.push(signal);
        if (signal === 'SIGTERM' && this.ignoreTerm) return true;
        this.exit(signal === 'SIGKILL' ? 137 : 0);
        return true;
    }

    exit(code: number): void {
        this.exitCode = code;
        this.emit('exit', code, null);
    }
}

const options: SupervisorOptions = {
    startupTimeoutSeconds: 5,
    drainGraceMs: 20,
    maxRestarts: 5,
    restartDecaySeconds: 300,
};

const entry: EngineEntry = { id: 'tone', displayName: 'Tone', license: { id: 'MIT', url: 'https://example.invalid' } };

/**
 * A handle already up, without spawning anything.
 *
 * `child` and `client` are what `start()` sets, and reaching past the privates is the price of
 * covering the stop sequence in a suite that runs where sockets do not. The socket suite covers the
 * same ground against a real worker when it can run.
 */
const started = (client: FakeClient, child: FakeChild) => {
    const handle = new LocalWorkerHandle('tone', entry, options, silent(), () => {});
    Object.assign(handle as unknown as { child: FakeChild; client: WorkerClient }, { child, client: asClient(client) });
    return handle;
};

describe('a remote worker handle', () => {
    it('terminates on an eviction and keeps its connection', async () => {
        // Closing the pool was what an eviction used to do, and `ensureUp` then handed out a client
        // that could not answer. Idle freeing makes this path routine.
        const client = new FakeClient();
        const handle = new RemoteWorkerHandle('remote', 'http://worker.invalid', asClient(client));

        await handle.stop('evict');

        expect(client.terminated).toBe(1);
        expect(client.closed).toBe(0);
        expect(await handle.ensureUp()).toBe(handle.client);
    });

    it('closes its connection on shutdown, because the process is not the core to exit', async () => {
        const client = new FakeClient();
        const handle = new RemoteWorkerHandle('remote', 'http://worker.invalid', asClient(client));

        await handle.stop('shutdown');

        expect(client.terminated).toBe(0);
        expect(client.closed).toBe(1);
    });
});

describe('a local worker handle', () => {
    it('asks for the verb before it signals, and never signals when the worker obeys', async () => {
        const child = new FakeChild();
        const client = new FakeClient();
        client.onTerminate = () => child.exit(0);

        await started(client, child).stop('evict');

        expect(client.terminated).toBe(1);
        expect(child.signals).toEqual([]);
        expect(child.exitCode).toBe(0);
    });

    it('signals when the verb does not land', async () => {
        const child = new FakeChild();
        const client = new FakeClient();
        client.refuseTerminate = true;

        await started(client, child).stop('evict');

        expect(client.terminated).toBe(1);
        expect(child.signals).toEqual(['SIGTERM']);
    });

    it('signals without asking on shutdown, which § 2 calls the same sequence', async () => {
        const child = new FakeChild();
        const client = new FakeClient();

        await started(client, child).stop('shutdown');

        expect(client.terminated).toBe(0);
        expect(child.signals).toEqual(['SIGTERM']);
    });

    it('kills a worker that took the verb and never went', async () => {
        const child = new FakeChild();
        child.ignoreTerm = true;
        const client = new FakeClient();

        await started(client, child).stop('evict');

        expect(client.terminated).toBe(1);
        expect(child.signals).toEqual(['SIGKILL']);
        expect(child.exitCode).toBe(137);
    });

    it('closes the connection once the process has gone, not before', async () => {
        const child = new FakeChild();
        const client = new FakeClient();
        client.onTerminate = () => {
            // The verb has to reach the worker while the connection is still open, which is the
            // ordering the old stop had backwards.
            expect(client.closed).toBe(0);
            child.exit(0);
        };

        await started(client, child).stop('evict');

        expect(client.closed).toBe(1);
    });
});

/**
 * Real processes, because what matters is whether one is left running. None of them binds a socket,
 * so unlike the supervision suite these run inside a sandbox too.
 */
describe('a worker that starts wrongly and does not exit', () => {
    const FOREVER = 'setInterval(() => {}, 1000);';
    const handshake = (fields: Record<string, unknown>) =>
        `console.log(${JSON.stringify(JSON.stringify({ ready: true, contract: 1, engine: 'tone', listen: 'unix:/unused', ...fields }))});`;

    let socketDir: string | undefined;
    const pids: number[] = [];

    afterEach(() => {
        for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
        if (socketDir !== undefined) rmSync(socketDir, { recursive: true, force: true });
        socketDir = undefined;
    });

    function alive(pid: number): boolean {
        try {
            process.kill(pid, 0);
            return true;
        } catch {
            return false;
        }
    }

    /** Each start prints its pid on stderr, which the core forwards to its log. */
    function handleFor(script: string, overrides: Partial<SupervisorOptions> = {}) {
        socketDir = mkdtempSync(join(tmpdir(), 'rh-'));
        const states: { process: string; restarts: number; lastError?: string }[] = [];
        const logger = new RhapsodeJsonLogger('warn', line => {
            const pid = /pid=(\d+)/.exec(line)?.[1];
            if (pid !== undefined) pids.push(Number(pid));
        });
        const command = { command: process.execPath, args: ['-e', `console.error('pid=' + process.pid); ${script}`] };
        const handle = new LocalWorkerHandle('tone', { ...entry, ...command }, { ...options, socketDir, ...overrides }, logger, state =>
            states.push(state),
        );
        return { handle, states };
    }

    it.each([
        ['prints something that is not a handshake', `console.log('Loading weights...'); ${FOREVER}`, /not a handshake: Loading weights/],
        ['speaks a contract this core does not', `${handshake({ contract: 99 })} ${FOREVER}`, /speaks contract 99/],
        ['answers to another name', `${handshake({ engine: 'noisy' })} ${FOREVER}`, /announced itself as "noisy"/],
    ])(
        'stops one that %s, and counts it',
        async (_what, script, message) => {
            const { handle, states } = handleFor(script, { startupTimeoutSeconds: 30, drainGraceMs: 5000 });

            await expect(handle.ensureUp()).rejects.toThrow(message);

            await vi.waitFor(() => expect(pids).toHaveLength(1));
            expect(alive(pids[0]!)).toBe(false);
            expect(handle.restarts).toBe(1);
            // The reason, rather than the signal the core itself sent.
            expect(handle.lastError).toMatch(message);
            expect(states.at(-1)).toMatchObject({ process: 'down', restarts: 1 });
        },
        60_000,
    );

    it('stops one that never announces itself, with SIGKILL when it ignores SIGTERM', async () => {
        const { handle } = handleFor(`process.on('SIGTERM', () => {}); ${FOREVER}`, { startupTimeoutSeconds: 5, drainGraceMs: 200 });

        await expect(handle.ensureUp()).rejects.toThrow(/did not announce itself in time/);

        await vi.waitFor(() => expect(pids).toHaveLength(1));
        expect(alive(pids[0]!)).toBe(false);
        expect(handle.restarts).toBe(1);
    }, 60_000);

    it('opens the circuit after maxRestarts of them, and spawns no more', async () => {
        const { handle, states } = handleFor(`console.log('nope'); ${FOREVER}`, { startupTimeoutSeconds: 30, maxRestarts: 2, drainGraceMs: 5000 });
        // It ran well once, long ago. That is no credit to a worker which cannot start now.
        Object.assign(handle as unknown as { upSince: DateTime }, { upSince: DateTime.utc().minus({ hours: 1 }) });

        await expect(handle.ensureUp()).rejects.toThrow(/not a handshake/);
        await expect(handle.ensureUp()).rejects.toThrow(/not a handshake/);
        expect(states.at(-1)).toMatchObject({ process: 'failed', restarts: 2 });

        await expect(handle.ensureUp()).rejects.toThrow(/failed to stay up 2 times/);
        await vi.waitFor(() => expect(pids).toHaveLength(2));
        expect(pids.filter(alive)).toEqual([]);
    }, 60_000);
});

describe('the socket directory', () => {
    const uid = process.getuid!();
    let parent: string;
    let directory: string;

    beforeEach(() => {
        parent = mkdtempSync(join(tmpdir(), 'rh-dir-'));
        directory = join(parent, 'sockets');
        mkdirSync(directory, { mode: 0o700 });
    });
    afterEach(() => rmSync(parent, { recursive: true, force: true }));

    it('is accepted when it is this user’s alone', async () => {
        await expect(refuseSharedDirectory(directory)).resolves.toBeUndefined();
    });

    it.each([0o755, 0o770, 0o701, 0o777])('is refused at mode %o, saying how to mend it', async mode => {
        chmodSync(directory, mode);
        await expect(refuseSharedDirectory(directory)).rejects.toThrow(`chmod 700 ${directory}`);
    });

    it('is refused when another user made it first', async () => {
        // A test cannot chown, so it asks as somebody else about a directory this user owns.
        await expect(refuseSharedDirectory(directory, uid + 1)).rejects.toThrow(/belongs to another user/);
    });

    it('is judged by where a link leads, not by the link', async () => {
        const link = join(parent, 'link');
        symlinkSync(directory, link);
        await expect(refuseSharedDirectory(link)).resolves.toBeUndefined();
        chmodSync(directory, 0o755);
        await expect(refuseSharedDirectory(link)).rejects.toThrow(/open to other users/);
    });

    it('stops a worker from starting, before anything is spawned', async () => {
        chmodSync(directory, 0o755);
        const handle = new LocalWorkerHandle('tone', { ...entry, command: '/nowhere' }, { ...options, socketDir: directory }, silent(), () => {});
        await expect(handle.ensureUp()).rejects.toThrow(/open to other users/);
    });
});
