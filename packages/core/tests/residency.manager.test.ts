import { DateTime } from 'luxon';
import { beforeEach, describe, expect, it } from 'vitest';

import type { WorkerHealth } from '@rhapsode/contract';

import { RhapsodeJsonLogger } from '../src/logging/rhapsode.logger.js';
import { EngineRegistry } from '../src/registry/engine.registry.js';
import type { ResidencyClock } from '../src/residency/residency.clock.js';
import { ResidencyManager, type ResidencyPolicy, type ResidentWorkers } from '../src/residency/residency.manager.js';

/**
 * Time the test moves by hand.
 *
 * `advance` awaits what it fires, so a test can assert on the state a timer left behind without
 * polling for it. That is the whole reason `ResidencyClock.after` takes an async callback.
 */
class ManualClock implements ResidencyClock {
    private instant = DateTime.utc().set({ millisecond: 0 });
    private readonly pending = new Set<{ due: DateTime; run: () => Promise<void> }>();

    now(): DateTime {
        return this.instant;
    }

    after(seconds: number, run: () => Promise<void>): () => void {
        const entry = { due: this.instant.plus({ seconds }), run };
        this.pending.add(entry);
        return () => this.pending.delete(entry);
    }

    /** Move time on, running whatever that makes due, oldest first. */
    async advance(seconds: number): Promise<void> {
        this.instant = this.instant.plus({ seconds });
        for (;;) {
            const due = [...this.pending]
                .filter(entry => entry.due <= this.instant)
                .sort((left, right) => left.due.toMillis() - right.due.toMillis())[0];
            if (due === undefined) return;
            this.pending.delete(due);
            await due.run();
        }
    }

    /**
     * The callbacks a jump of this many seconds would fire, taken without firing them.
     *
     * Holding one and running it later is how a test reproduces a timer already on its way when
     * something cancelled it, which is the one case cancelling cannot cover.
     */
    due(seconds: number): (() => Promise<void>)[] {
        const at = this.instant.plus({ seconds });
        return [...this.pending].filter(entry => entry.due <= at).map(entry => entry.run);
    }

    get armed(): number {
        return this.pending.size;
    }
}

type Call = `${string}:${'load' | 'unload' | 'stop'}${string}`;

class FakeWorkers implements ResidentWorkers {
    readonly calls: Call[] = [];
    failNextLoad: string | undefined;
    /** What a worker reports the load cost, or nothing where it could not measure. */
    modelBytes: number | undefined;

    async client(id: string) {
        return {
            load: async (variant?: string): Promise<WorkerHealth> => {
                this.calls.push(`${id}:load:${variant ?? ''}`);
                const failure = this.failNextLoad;
                if (failure !== undefined) {
                    this.failNextLoad = undefined;
                    throw new Error(failure);
                }
                return {
                    process: 'up',
                    model: 'loaded',
                    ...(variant === undefined ? {} : { variant }),
                    ...(this.modelBytes === undefined ? {} : { modelBytes: this.modelBytes }),
                };
            },
            unload: async (): Promise<WorkerHealth> => {
                this.calls.push(`${id}:unload`);
                return { process: 'up', model: 'unloaded' };
            },
        };
    }

    handle(id: string) {
        return {
            stop: async (reason: 'shutdown' | 'evict' | 'uninstall'): Promise<void> => {
                this.calls.push(`${id}:stop:${reason}`);
            },
        };
    }
}

const silent = () => new RhapsodeJsonLogger('error', () => {});

const MIT = { code: 'MIT', weights: 'MIT', weightsCommercialUse: true };

/**
 * Let a queued acquire reach its wait, which is several microtasks past the call.
 *
 * Advancing a hand-driven clock before the waiter has armed fires nothing, so without this the
 * queueing tests assert on a queue that has not formed yet.
 */
const settle = () => new Promise<void>(fulfil => setImmediate(fulfil));

describe('the residency manager', () => {
    let clock: ManualClock;
    let workers: FakeWorkers;
    let engines: EngineRegistry;

    /** Keep-alive off unless a test is about the keep-alive, so nothing else expires mid-assertion. */
    const build = (policy: Partial<ResidencyPolicy> = {}) =>
        new ResidencyManager(workers, engines, silent(), { maxResidentModels: 1, evictionWaitSeconds: 30, keepAliveSeconds: -1, ...policy }, clock);

    beforeEach(() => {
        clock = new ManualClock();
        workers = new FakeWorkers();
        engines = new EngineRegistry();
    });

    it('loads once for two concurrent acquires of the same cold model', async () => {
        const residency = build();

        const [first, second] = await Promise.all([residency.acquire('tone', 'fast'), residency.acquire('tone', 'fast')]);

        expect(workers.calls).toEqual(['tone:load:fast']);
        expect(residency.summary()).toMatchObject({ resident: 1, max: 1 });
        first.release();
        second.release();
    });

    it('reports the model loaded, and unloaded again once it goes', async () => {
        const residency = build();

        const lease = await residency.acquire('tone', 'fast');
        expect(engines.state('tone')).toMatchObject({ model: 'loaded', variant: 'fast' });

        lease.release();
        await residency.forget('tone', async () => {});
        expect(residency.summary().resident).toBe(0);
    });

    it('leaves nothing resident when the load fails', async () => {
        const residency = build();
        workers.failNextLoad = 'no weights';

        await expect(residency.acquire('tone', 'fast')).rejects.toThrow('no weights');
        expect(residency.summary().resident).toBe(0);
        expect(engines.state('tone')).toMatchObject({ model: 'unloaded', variant: undefined });
    });

    it('terminates the least recently used model to make room', async () => {
        const residency = build({ maxResidentModels: 2 });

        (await residency.acquire('tone', 'fast')).release();
        await clock.advance(1);
        (await residency.acquire('piper', 'fast')).release();
        await clock.advance(1);

        const lease = await residency.acquire('kokoro', 'fast');

        // Terminate rather than unload: an eviction exists to get the card back, and an unload
        // keeps the worker's CUDA context. § 3.
        expect(workers.calls).toContain('tone:stop:evict');
        expect(workers.calls).not.toContain('piper:stop:evict');
        lease.release();
    });

    it('unloads rather than terminates when the same engine changes variant', async () => {
        const residency = build();

        (await residency.acquire('tone', 'fast')).release();
        const lease = await residency.acquire('tone', 'slow');

        expect(workers.calls).toEqual(['tone:load:fast', 'tone:unload', 'tone:load:slow']);
        lease.release();
    });

    it('queues behind a model that is speaking rather than evicting it', async () => {
        const residency = build();

        const speaking = await residency.acquire('tone', 'fast');
        const queued = residency.acquire('piper', 'fast');

        await settle();
        expect(residency.waiting).toBe(1);
        expect(workers.calls).toEqual(['tone:load:fast']);

        speaking.release();
        const lease = await queued;
        expect(workers.calls).toEqual(['tone:load:fast', 'tone:stop:evict', 'piper:load:fast']);
        lease.release();
    });

    it('refuses once it has waited out the eviction budget', async () => {
        const residency = build({ evictionWaitSeconds: 30 });

        const speaking = await residency.acquire('tone', 'fast');
        const queued = residency.acquire('piper', 'fast');

        await settle();
        await clock.advance(31);

        await expect(queued).rejects.toThrow(/waited 30s for a slot and tone is still speaking/);
        speaking.release();
    });

    it('wakes a request still waiting when an earlier one has timed out', async () => {
        // The one that gave up left its wake in the queue, so the next release spent itself on a
        // request that had already been refused and the live one slept out its whole deadline.
        const residency = build({ evictionWaitSeconds: 30 });

        const speaking = await residency.acquire('tone', 'fast');
        const impatient = residency.acquire('piper', 'fast');
        await settle();
        await clock.advance(20);
        const patient = residency.acquire('kokoro', 'fast');
        await settle();
        const refused = expect(impatient).rejects.toThrow(/waited 30s/);
        await clock.advance(11);
        await refused;

        speaking.release();
        await settle();

        expect(workers.calls).toContain('kokoro:load:fast');
        expect(residency.waiting).toBe(0);
        (await patient).release();
    });

    it('wakes everybody waiting, so two requests for one model share it at once', async () => {
        const residency = build();

        const speaking = await residency.acquire('tone', 'fast');
        const first = residency.acquire('piper', 'fast');
        const second = residency.acquire('piper', 'fast');
        await settle();
        expect(residency.waiting).toBe(2);

        speaking.release();
        await settle();

        // Neither has let go, and both have a lease.
        expect(residency.waiting).toBe(0);
        expect(workers.calls.filter(call => call === 'piper:load:fast')).toHaveLength(1);
        (await first).release();
        (await second).release();
    });

    it('does not strand the next request when the one that was woken fails to load', async () => {
        // The failure leaves the slot empty and takes no lease, so nothing would ever release it.
        const residency = build();

        const speaking = await residency.acquire('tone', 'fast');
        const doomed = expect(residency.acquire('piper', 'fast')).rejects.toThrow('no weights');
        const next = residency.acquire('kokoro', 'fast');
        await settle();

        workers.failNextLoad = 'no weights';
        speaking.release();
        await doomed;
        await settle();

        expect(workers.calls).toContain('kokoro:load:fast');
        (await next).release();
    });

    it('stops waiting for a request that has been given up, and never loads for it', async () => {
        const residency = build();

        const speaking = await residency.acquire('tone', 'fast');
        const caller = new AbortController();
        const queued = expect(residency.acquire('piper', 'fast', {}, caller.signal)).rejects.toMatchObject({ code: 'model_unavailable' });
        await settle();
        expect(residency.waiting).toBe(1);

        caller.abort();
        await queued;
        expect(residency.waiting).toBe(0);
        expect(clock.armed).toBe(0);

        speaking.release();
        await settle();
        // The model it was waiting to evict is still there for the next request that wants it.
        expect(workers.calls).toEqual(['tone:load:fast']);
    });

    it('takes no lease for a request given up before it asked', async () => {
        const residency = build();
        await expect(residency.acquire('tone', 'fast', {}, AbortSignal.abort())).rejects.toMatchObject({ code: 'model_unavailable' });
        expect(workers.calls).toEqual([]);
    });

    it('counts a lease once however many times it is released', async () => {
        // A double release lets the next request evict a model that is still speaking, which is why
        // the flag on the lease is not optional.
        const residency = build();

        const first = await residency.acquire('tone', 'fast');
        const second = await residency.acquire('tone', 'fast');
        first.release();
        first.release();

        const queued = residency.acquire('piper', 'fast');
        await settle();
        expect(residency.waiting).toBe(1);

        second.release();
        (await queued).release();
    });

    describe('the keep-alive', () => {
        it('unloads a model that has been idle for its keep-alive, and keeps the worker', async () => {
            const residency = build({ keepAliveSeconds: 300 });

            (await residency.acquire('tone', 'fast')).release();
            await clock.advance(299);
            expect(residency.summary().resident).toBe(1);

            await clock.advance(1);
            // Unload, not terminate: once the SDK collects, an unload leaves only the worker's CUDA
            // context, about 300 MiB, and the next request reloads in seconds without starting a
            // worker first. § 3.
            expect(workers.calls).toContain('tone:unload');
            expect(workers.calls).not.toContain('tone:stop:evict');
            expect(residency.summary().resident).toBe(0);
            expect(engines.state('tone')).toMatchObject({ model: 'unloaded' });
        });

        it('keeps a model for good when the keep-alive says never', async () => {
            const residency = build({ keepAliveSeconds: -1 });

            (await residency.acquire('tone', 'fast')).release();

            expect(clock.armed).toBe(0);
            await clock.advance(86_400);
            expect(residency.summary().resident).toBe(1);
        });

        it('lets an engine that is expensive to load keep its model longer than the rest', async () => {
            const residency = build({ keepAliveSeconds: 60 });
            engines.declare({ id: 'tone', displayName: 'Tone', license: MIT, keepAliveSeconds: 600 });

            (await residency.acquire('tone', 'fast')).release();
            await clock.advance(60);
            expect(residency.summary().resident).toBe(1);

            await clock.advance(540);
            expect(workers.calls).toContain('tone:unload');
        });

        it('lets a request outrank the engine and the server', async () => {
            const residency = build({ keepAliveSeconds: 600 });
            engines.declare({ id: 'tone', displayName: 'Tone', license: MIT, keepAliveSeconds: 300 });

            (await residency.acquire('tone', 'fast', { keepAliveSeconds: 30 })).release();
            await clock.advance(30);

            expect(workers.calls).toContain('tone:unload');
        });

        it('lets the last request to ask win, which is the only one still waiting', async () => {
            const residency = build({ keepAliveSeconds: 600 });

            const first = await residency.acquire('tone', 'fast', { keepAliveSeconds: -1 });
            const second = await residency.acquire('tone', 'fast', { keepAliveSeconds: 30 });
            first.release();
            second.release();

            await clock.advance(30);
            expect(workers.calls).toContain('tone:unload');
        });

        it('puts the engine’s own answer back when a request says nothing', async () => {
            const residency = build({ keepAliveSeconds: 600 });
            engines.declare({ id: 'tone', displayName: 'Tone', license: MIT, keepAliveSeconds: 60 });

            (await residency.acquire('tone', 'fast', { keepAliveSeconds: 5 })).release();
            await clock.advance(4);
            (await residency.acquire('tone', 'fast')).release();

            await clock.advance(1);
            expect(residency.summary().resident).toBe(1);
            await clock.advance(59);
            expect(workers.calls).toContain('tone:unload');
        });

        it('frees a model at zero only once every request has let go', async () => {
            const residency = build({ keepAliveSeconds: -1 });

            const first = await residency.acquire('tone', 'fast', { keepAliveSeconds: 0 });
            const second = await residency.acquire('tone', 'fast', { keepAliveSeconds: 0 });

            first.release();
            await clock.advance(0);
            expect(residency.summary().resident).toBe(1);

            second.release();
            await clock.advance(0);
            expect(residency.summary().resident).toBe(0);
        });

        it('lets an engine pin its model against a server-wide deadline', async () => {
            const residency = build({ keepAliveSeconds: 60 });
            engines.declare({ id: 'tone', displayName: 'Tone', license: MIT, keepAliveSeconds: -1 });

            (await residency.acquire('tone', 'fast')).release();

            expect(clock.armed).toBe(0);
            await clock.advance(86_400);
            expect(residency.summary().resident).toBe(1);
        });

        it('frees a model as soon as the last request lets go, at zero', async () => {
            const residency = build({ keepAliveSeconds: 0 });

            const first = await residency.acquire('tone', 'fast');
            const second = await residency.acquire('tone', 'fast');

            first.release();
            await clock.advance(0);
            expect(residency.summary().resident).toBe(1);

            second.release();
            await clock.advance(0);
            expect(workers.calls).toContain('tone:unload');
            expect(residency.summary().resident).toBe(0);
        });

        it('disarms while the model is speaking again', async () => {
            const residency = build({ keepAliveSeconds: 60 });

            (await residency.acquire('tone', 'fast')).release();
            const speaking = await residency.acquire('tone', 'fast');
            await clock.advance(60);

            expect(workers.calls).toEqual(['tone:load:fast']);
            expect(residency.summary().resident).toBe(1);
            speaking.release();
        });

        it('spares a model that was used again while its expiry was already on its way', async () => {
            // Cancelling covers the model picked up again in time; it cannot recall a callback
            // already dispatched. Without the deadline check that callback terminates a model used
            // a millisecond ago, and at five minutes by default this is a race that would run all
            // day on a busy box.
            const residency = build({ keepAliveSeconds: 60 });

            (await residency.acquire('tone', 'fast')).release();
            await clock.advance(59);

            // The expiry is a second away and about to fire when the model is asked for again.
            const dispatched = clock.due(1);
            expect(dispatched).toHaveLength(1);
            (await residency.acquire('tone', 'fast')).release();

            await clock.advance(1);
            await Promise.all(dispatched.map(run => run()));

            expect(residency.summary().resident).toBe(1);
            expect(workers.calls).toEqual(['tone:load:fast']);
        });

        it('drops every expiry when the core is going down', async () => {
            const residency = build({ keepAliveSeconds: 60 });

            (await residency.acquire('tone', 'fast')).release();
            residency.stopExpiry();

            expect(clock.armed).toBe(0);
            await clock.advance(600);
            expect(workers.calls).toEqual(['tone:load:fast']);
        });

        describe('changed while a model sits idle', () => {
            // PATCH /settings changes the policy object the manager holds, then re-arms. § 10.
            const holding = (keepAliveSeconds: number) => {
                const policy: ResidencyPolicy = { maxResidentModels: 1, evictionWaitSeconds: 30, keepAliveSeconds };
                return { policy, residency: new ResidencyManager(workers, engines, silent(), policy, clock) };
            };

            it('counts a shorter keep-alive from the last use, so a model already past it goes now', async () => {
                const { policy, residency } = holding(300);
                (await residency.acquire('tone', 'fast')).release();
                await clock.advance(100);

                policy.keepAliveSeconds = 60;
                await residency.rearmExpiry();
                await clock.advance(0);

                expect(workers.calls).toContain('tone:unload');
                expect(residency.summary().resident).toBe(0);
            });

            it('moves the deadline /residency reports when the keep-alive grows', async () => {
                const { policy, residency } = holding(60);
                (await residency.acquire('tone', 'fast')).release();
                const lastUsed = clock.now();
                await clock.advance(30);

                policy.keepAliveSeconds = 600;
                await residency.rearmExpiry();
                await clock.advance(40);

                expect(residency.summary().resident).toBe(1);
                expect(residency.models()[0]!.expiresAt).toBe(lastUsed.plus({ seconds: 600 }).toISO());
                expect(clock.armed).toBe(1);
            });

            it('takes an engine’s own keep-alive changed in the registry', async () => {
                const { residency } = holding(600);
                engines.declare({ id: 'tone', displayName: 'Tone', license: MIT, keepAliveSeconds: 600 });
                (await residency.acquire('tone', 'fast')).release();
                await clock.advance(10);

                engines.retune('tone', 20);
                await residency.rearmExpiry();
                await clock.advance(10);

                expect(residency.summary().resident).toBe(0);
            });

            it('drops the deadline for a keep-alive of -1', async () => {
                const { policy, residency } = holding(60);
                (await residency.acquire('tone', 'fast')).release();

                policy.keepAliveSeconds = -1;
                await residency.rearmExpiry();

                expect(residency.models()[0]).not.toHaveProperty('expiresAt');
                expect(clock.armed).toBe(0);
            });

            it('leaves a model being spoken alone, and gives it the new keep-alive when it is let go', async () => {
                const { policy, residency } = holding(600);
                const lease = await residency.acquire('tone', 'fast');

                policy.keepAliveSeconds = 5;
                await residency.rearmExpiry();
                expect(clock.armed).toBe(0);

                lease.release();
                await clock.advance(5);
                expect(residency.summary().resident).toBe(0);
            });
        });
    });

    describe('what is on the card', () => {
        it('lists a resident with its expiry, and keeps the size the worker measured', async () => {
            const residency = build({ keepAliveSeconds: 60 });
            workers.modelBytes = 3_355_443_200;

            const speaking = await residency.acquire('tone', 'fast');

            // No expiry while it is speaking: the deadline starts when the last request lets go.
            expect(residency.models()).toEqual([
                {
                    engine: 'tone',
                    variant: 'fast',
                    leases: 1,
                    lastUsedAt: clock.now().toISO(),
                    keepAliveSeconds: 60,
                    sizeBytes: 3_355_443_200,
                },
            ]);

            speaking.release();
            expect(residency.models()[0]!.expiresAt).toBe(clock.now().plus({ seconds: 60 }).toISO());
        });

        it('leaves the size out when the worker could not measure one', async () => {
            const residency = build();
            (await residency.acquire('tone', 'fast')).release();

            expect(residency.models()[0]).not.toHaveProperty('sizeBytes');
        });

        it('has no expiry for a model that never expires', async () => {
            const residency = build({ keepAliveSeconds: -1 });
            (await residency.acquire('tone', 'fast')).release();

            expect(residency.models()[0]).toMatchObject({ keepAliveSeconds: -1 });
            expect(residency.models()[0]).not.toHaveProperty('expiresAt');
        });

        it('reports the keep-alive actually in force, not the server default', async () => {
            const residency = build({ keepAliveSeconds: 600 });
            engines.declare({ id: 'tone', displayName: 'Tone', license: MIT, keepAliveSeconds: 120 });

            (await residency.acquire('tone', 'fast')).release();
            expect(residency.models()[0]).toMatchObject({ keepAliveSeconds: 120 });

            (await residency.acquire('tone', 'fast', { keepAliveSeconds: 5 })).release();
            expect(residency.models()[0]).toMatchObject({ keepAliveSeconds: 5 });
        });

        it('is empty once the last model has gone', async () => {
            const residency = build({ keepAliveSeconds: 30 });

            (await residency.acquire('tone', 'fast')).release();
            expect(residency.models()).toHaveLength(1);

            await clock.advance(30);
            expect(residency.models()).toEqual([]);
        });
    });

    describe('freeing a model on request', () => {
        it('terminates by default, because somebody asking for memory back means all of it', async () => {
            const residency = build();
            (await residency.acquire('tone', 'fast')).release();

            await residency.free('tone', 'terminate');

            expect(workers.calls).toEqual(['tone:load:fast', 'tone:stop:evict']);
            expect(residency.models()).toEqual([]);
            expect(engines.state('tone')).toMatchObject({ model: 'unloaded' });
        });

        it('keeps the process when asked for the soft verb', async () => {
            const residency = build();
            (await residency.acquire('tone', 'fast')).release();

            await residency.free('tone', 'unload');

            expect(workers.calls).toEqual(['tone:load:fast', 'tone:unload']);
            expect(residency.summary().resident).toBe(0);
        });

        it('refuses while the engine is speaking, rather than truncating the stream', async () => {
            const residency = build();
            const speaking = await residency.acquire('tone', 'fast');

            await expect(residency.free('tone', 'terminate')).rejects.toThrow(/is speaking/);
            expect(residency.summary().resident).toBe(1);

            speaking.release();
            await residency.free('tone', 'terminate');
            expect(residency.summary().resident).toBe(0);
        });

        it('is idempotent, and a soft unload of nothing spawns nothing', async () => {
            const residency = build();

            await residency.free('tone', 'unload');
            await residency.free('tone', 'unload');

            expect(workers.calls).toEqual([]);
        });

        it('still ends a process that is holding no model', async () => {
            // How an operator reclaims what a variant switch left stranded: the unload freed the
            // weights and the process keeps its CUDA context until it goes.
            const residency = build();

            await residency.free('tone', 'terminate');

            expect(workers.calls).toEqual(['tone:stop:evict']);
        });

        it('drops the expiry with the model, so no timer fires for something already gone', async () => {
            const residency = build({ keepAliveSeconds: 60 });
            (await residency.acquire('tone', 'fast')).release();

            await residency.free('tone', 'terminate');

            expect(clock.armed).toBe(0);
            await clock.advance(120);
            expect(workers.calls).toEqual(['tone:load:fast', 'tone:stop:evict']);
        });
    });

    describe('forget', () => {
        it('runs the removal while nothing can load the engine', async () => {
            const residency = build();
            (await residency.acquire('tone', 'fast')).release();

            let removed = false;
            await residency.forget('tone', async () => {
                removed = true;
            });

            expect(removed).toBe(true);
            expect(residency.summary().resident).toBe(0);
        });

        it('refuses while the engine is speaking, rather than truncating the stream', async () => {
            const residency = build();
            const speaking = await residency.acquire('tone', 'fast');

            await expect(residency.forget('tone', async () => {})).rejects.toThrow(/is speaking/);
            speaking.release();
        });
    });

    describe('replace', () => {
        it('swaps at once an engine that is not speaking, and takes it off the card', async () => {
            const residency = build();
            (await residency.acquire('tone', 'fast')).release();

            let swapped = false;
            await residency.replace(
                'tone',
                async () => {
                    swapped = true;
                },
                600,
            );

            expect(swapped).toBe(true);
            expect(residency.summary().resident).toBe(0);
        });

        it('waits for a speaking engine to finish rather than refusing, and swaps then', async () => {
            // A reinstall's caller has usually gone, so a refusal here would be one nobody reads. § 10.
            const residency = build();
            const speaking = await residency.acquire('tone', 'fast');

            let swapped = false;
            const replacing = residency.replace(
                'tone',
                async () => {
                    swapped = true;
                },
                600,
            );
            await settle();
            await clock.advance(5);
            expect(swapped).toBe(false);

            speaking.release();
            await settle();
            await clock.advance(1);
            await replacing;
            expect(swapped).toBe(true);
        });

        it('gives up with conflict past its wait, having changed nothing', async () => {
            const residency = build();
            const speaking = await residency.acquire('tone', 'fast');

            let swapped = false;
            const replacing = residency.replace(
                'tone',
                async () => {
                    swapped = true;
                },
                10,
            );
            const outcome = expect(replacing).rejects.toThrow(/still speaking after 10s/);
            for (let second = 0; second < 12; second += 1) {
                await settle();
                await clock.advance(1);
            }
            await outcome;

            expect(swapped).toBe(false);
            expect(residency.summary().resident).toBe(1);
            speaking.release();
        });

        it('does not count as a request waiting for a slot', async () => {
            const residency = build();
            const speaking = await residency.acquire('tone', 'fast');

            const replacing = residency.replace('tone', async () => {}, 600);
            await settle();
            expect(residency.summary().waiting).toBe(0);

            speaking.release();
            await settle();
            await clock.advance(1);
            await replacing;
        });
    });
});
