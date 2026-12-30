import { Injectable } from 'injectkit';
import { Logger } from '@maroonedsoftware/logger';

import { RhapsodeError } from '../errors/rhapsode.error.js';
import { EngineRegistry } from '../registry/engine.registry.js';
import { LocalWorkerHandle, RemoteWorkerHandle, type SupervisorOptions, type WorkerHandle } from './worker.handle.js';
import type { WorkerClient } from './worker.client.js';

/**
 * Every worker, local or remote, behind one interface.
 *
 * Nothing above this line knows which kind it is holding. That is the property § 1 is built on, and
 * it is only true because the difference is confined to two classes below.
 */
@Injectable()
export class WorkerRegistry {
    private readonly handles = new Map<string, WorkerHandle>();
    private stopping?: Promise<void>;
    /** Engines whose worker `forget` is still stopping, each settling once that engine is changed. */
    private readonly forgetting = new Map<string, Promise<void>>();

    constructor(
        private readonly engines: EngineRegistry,
        private readonly logger: Logger,
        private readonly options: SupervisorOptions,
    ) {}

    handle(id: string): WorkerHandle {
        const existing = this.handles.get(id);
        if (existing !== undefined) return existing;

        if (this.forgetting.has(id)) {
            throw new RhapsodeError('model_unavailable', `"${id}" is being removed or reinstalled, and its worker is still stopping`);
        }
        const entry = this.engines.entry(id);
        if (entry === undefined) throw RhapsodeError.unknownEngine(id, this.engines.ids());

        const handle: WorkerHandle =
            entry.url === undefined
                ? new LocalWorkerHandle(id, entry, this.options, this.logger, state => this.engines.observe(id, state as never))
                : new RemoteWorkerHandle(id, entry.url);

        this.handles.set(id, handle);
        return handle;
    }

    /**
     * Bring the process up if it is not, which is cheap. Loading a model is not, and is separate.
     *
     * One asked for while the engine is being removed or reinstalled waits for that to finish, which
     * the drain grace bounds, and is then answered by what is true: the new worker, or no such engine.
     */
    async client(id: string): Promise<WorkerClient> {
        await this.forgetting.get(id);
        return this.handle(id).ensureUp();
    }

    /**
     * Stop an engine's worker, drop its handle, and run `change` before anybody can have a new one.
     *
     * A handle captures the entry it was built from, so without this an engine reinstalled at
     * runtime would go on spawning the old command from the old virtualenv.
     *
     * `change` is what the caller does to the engine registry, and it is run here because stopping
     * takes up to the drain grace. The handle is gone for all of it and the old entry is not, so any
     * request in that window built a handle from the old entry: a worker started from a virtualenv
     * about to be deleted, or one that outlived a reinstall and went on serving the old version. Not
     * even a turn of the event loop may separate the two, so it cannot be the caller's next line.
     */
    async forget(id: string, change: () => void = () => {}): Promise<void> {
        const handle = this.handles.get(id);
        if (handle === undefined) {
            change();
            return;
        }
        this.handles.delete(id);
        let settled!: () => void;
        this.forgetting.set(id, new Promise<void>(fulfil => (settled = fulfil)));
        try {
            await handle.stop('uninstall');
            change();
        } finally {
            this.forgetting.delete(id);
            settled();
        }
    }

    /**
     * Stop every worker, once, however many callers ask.
     *
     * Closing the app and ServerKit's shutdown both arrive here in the same tick. Two passes would
     * signal every worker twice and arm two SIGKILL timers each, and the second caller returning
     * before the first had finished would let the process exit with workers still draining.
     */
    async stopAll(): Promise<void> {
        this.stopping ??= (async () => {
            const handles = [...this.handles.values()];
            this.handles.clear();
            await Promise.allSettled(handles.map(handle => handle.stop('shutdown')));
        })().finally(() => {
            this.stopping = undefined;
        });
        return this.stopping;
    }
}
