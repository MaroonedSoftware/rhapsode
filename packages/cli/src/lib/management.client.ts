import { setTimeout } from 'node:timers/promises';

import {
    Capabilities,
    CatalogEntry,
    EngineSummary,
    FeedEvent,
    InstallJob,
    ReinstallOutdated,
    ResidencyDetail,
    Settings,
    UpdateStatus,
    Voice,
    type SettingsPatch,
    type License,
} from '@rhapsode/contract';

/**
 * A client for the management routes in protocol.md § 10, and nothing else.
 *
 * The wizard holds no install logic of its own: everything it does, a web page does through the
 * same routes. That is what keeps the two from drifting, and it is why this file is small.
 */

/** A refusal the server explained, with the protocol's code. */
export class ManagementError extends Error {
    constructor(
        message: string,
        readonly code: string | undefined,
        readonly status: number,
        /** The weights licence somebody has to accept first, where that is why. § 10. */
        readonly acceptLicense?: string,
    ) {
        super(message);
        this.name = 'ManagementError';
    }
}

/** Nothing answered. The one failure where the fix is not in the response: start the server. */
export class ServerUnreachable extends Error {
    constructor(
        readonly base: string,
        options?: { cause?: unknown },
    ) {
        super(`nothing is answering at ${base}`, options);
        this.name = 'ServerUnreachable';
    }
}

/** A web page answered where the API should have. The fix is in the address, so the message is it. */
export class WebPageAnswered extends Error {
    constructor(base: string) {
        super(
            `${base} answered with a web page rather than the management API. ` +
                (base.endsWith('/api')
                    ? 'Point --server at the rhapsode server itself.'
                    : `If that is rhapsode's own page, use --server ${base}/api`),
        );
        this.name = 'WebPageAnswered';
    }
}

/**
 * The server stopped answering while a job was being followed, so how the job ended is not known.
 *
 * Its own error because neither of the others is true of it: the job was accepted and may well be
 * running, so "start the server and run this again" would ask for a second install of the first.
 */
export class JobLost extends Error {
    constructor(message: string, options?: { cause?: unknown }) {
        super(message, options);
        this.name = 'JobLost';
    }
}

/** Loopback by address rather than `localhost`, which can resolve to an address the guard refuses. */
export const serverBase = (port: number, override?: string): string => (override ?? `http://127.0.0.1:${port}`).replace(/\/+$/, '');

/** Both licences on one line, weights named separately, because that is the one that decides. */
export const describeLicense = (license: License): string =>
    `code ${license.code}, weights ${license.weights} (${license.weightsCommercialUse ? 'commercial use allowed' : 'NOT for commercial use'})`;

/** A job's last event: a `progress` whose status is no longer `running`. The client closes on it. */
export const isFinal = (event: FeedEvent): boolean => event.kind === 'progress' && event.progress?.status !== 'running';

/** A job that will not change again. */
const isFinished = (job: InstallJob): boolean => job.state === 'succeeded' || job.state === 'failed';

/** Worth asking again: nothing answered, or a proxy in front of the core said the core did not. */
const isTransient = (error: unknown): boolean =>
    error instanceof ServerUnreachable || (error instanceof ManagementError && [502, 503, 504].includes(error.status));

/** How long to wait before reopening a dropped stream, and how many times running to find nobody there. */
export interface ReconnectOptions {
    delayMs: number;
    attempts: number;
}

/** Half a minute, which outlasts a proxy reloading or a laptop changing networks. */
const RECONNECT: ReconnectOptions = { delayMs: 1000, attempts: 30 };

export interface FollowOptions {
    /** The stream dropped and is about to be reopened. */
    onDrop?: () => void;
}

/** A voice to make: from a file, or mixed from voices the engine has, and never both. § 7. */
export type NewVoice = { id: string; label?: string } & ({ reference: File; transcript?: string } | { blend: string });

export interface SseFrame {
    id?: number;
    event?: string;
    data?: string;
}

/**
 * Server-sent events, parsed as they arrive.
 *
 * A chunk can end mid-frame, so what does not yet end in a blank line is held for the next one.
 * Comments (the heartbeat) produce no frame.
 */
export class SseFrames {
    private buffered = '';

    push(chunk: string): SseFrame[] {
        this.buffered += chunk.replace(/\r\n/g, '\n');
        const frames: SseFrame[] = [];
        let boundary: number;
        while ((boundary = this.buffered.indexOf('\n\n')) !== -1) {
            const block = this.buffered.slice(0, boundary);
            this.buffered = this.buffered.slice(boundary + 2);
            const frame: SseFrame = {};
            const data: string[] = [];
            for (const line of block.split('\n')) {
                if (line.startsWith(':')) continue;
                const colon = line.indexOf(':');
                const field = colon === -1 ? line : line.slice(0, colon);
                const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
                if (field === 'id') frame.id = Number(value);
                else if (field === 'event') frame.event = value;
                else if (field === 'data') data.push(value);
            }
            if (data.length > 0) frame.data = data.join('\n');
            if (frame.data !== undefined || frame.event !== undefined) frames.push(frame);
        }
        return frames;
    }
}

export class ManagementClient {
    constructor(
        readonly base: string,
        private readonly token?: string,
        private readonly reconnect: ReconnectOptions = RECONNECT,
    ) {}

    async catalog(): Promise<CatalogEntry[]> {
        return CatalogEntry.array().parse(await this.json('GET', '/catalog'));
    }

    /** With `pull`, a variant, the same job downloads it once the engine is registered. protocol.md § 10. */
    /** `accept` is the weights licence, as the catalog names it, that a person said yes to. § 10. */
    async install(engine: string, accept: string, pull?: string): Promise<InstallJob> {
        const query = `?accept=${encodeURIComponent(accept)}${pull === undefined ? '' : `&pull=${encodeURIComponent(pull)}`}`;
        return InstallJob.parse(await this.json('POST', `/engines/${encodeURIComponent(engine)}/install${query}`));
    }

    /**
     * Rebuild an installed engine beside itself. `accept` only where the server asked for it: it
     * knows what the last install accepted, and the client does not. § 10.
     */
    async reinstall(engine: string, accept?: string): Promise<InstallJob> {
        const query = accept === undefined ? '' : `?accept=${encodeURIComponent(accept)}`;
        return InstallJob.parse(await this.json('POST', `/engines/${encodeURIComponent(engine)}/reinstall${query}`));
    }

    /** Stop an engine's worker and delete its virtualenv. Only one this server installed. § 10. */
    async uninstall(engine: string): Promise<void> {
        // A 204, so there is no body to read.
        await this.send('DELETE', `/engines/${encodeURIComponent(engine)}`);
    }

    /** A reinstall for every outdated engine this server installed, and what it skipped. § 10. */
    async reinstallOutdated(): Promise<ReinstallOutdated> {
        return ReinstallOutdated.parse(await this.json('POST', '/installs/outdated'));
    }

    /** What this box has, each with `outdated` where the core can say. § 9. */
    async engines(): Promise<EngineSummary[]> {
        return EngineSummary.array().parse(await this.json('GET', '/engines'));
    }

    /** Whether a newer release exists, as the core last heard. Never waits on GitHub. § 9. */
    async updateStatus(): Promise<UpdateStatus> {
        return UpdateStatus.parse(await this.json('GET', '/update'));
    }

    /** Ask GitHub now, for a person who asked. At most one real request in five minutes. § 9. */
    async checkForUpdate(): Promise<UpdateStatus> {
        return UpdateStatus.parse(await this.json('POST', '/update/check'));
    }

    async pull(engine: string, variant?: string): Promise<InstallJob> {
        return InstallJob.parse(await this.json('POST', `/engines/${encodeURIComponent(engine)}/pull`, variant === undefined ? {} : { variant }));
    }

    /**
     * Load a variant that compiles and unload it, so its first request does not compile. It takes a
     * slot on the card and may evict an idle model, which is why it is asked for by name. § 10.
     */
    async warm(engine: string, variant?: string): Promise<InstallJob> {
        return InstallJob.parse(await this.json('POST', `/engines/${encodeURIComponent(engine)}/warm`, variant === undefined ? {} : { variant }));
    }

    /**
     * An engine's capability document. Not a management route, but the only place a client learns
     * which variants compile, which is half of what is left to warm. Starts the worker if it is
     * not running, which costs tens of megabytes and loads nothing. § 4 and § 10.
     */
    async capabilities(engine: string): Promise<Capabilities> {
        return Capabilities.parse(await this.json('GET', `/engines/${encodeURIComponent(engine)}/capabilities`));
    }

    /** An engine's voices, built in and made. Starts the worker, like `capabilities`. § 7. */
    async voices(engine: string): Promise<Voice[]> {
        return Voice.array().parse(await this.json('GET', `/engines/${encodeURIComponent(engine)}/voices`));
    }

    /** Make a voice, as the multipart form the web page sends. An id that exists is replaced. § 7. */
    async createVoice(engine: string, voice: NewVoice): Promise<Voice> {
        const form = new FormData();
        form.set('id', voice.id);
        if (voice.label !== undefined) form.set('label', voice.label);
        if ('blend' in voice) {
            form.set('blend', voice.blend);
        } else {
            if (voice.transcript !== undefined) form.set('transcript', voice.transcript);
            form.set('reference', voice.reference, voice.reference.name);
        }
        return Voice.parse(await this.json('POST', `/engines/${encodeURIComponent(engine)}/voices`, form));
    }

    async deleteVoice(engine: string, voice: string): Promise<void> {
        await this.send('DELETE', `/engines/${encodeURIComponent(engine)}/voices/${encodeURIComponent(voice)}`);
    }

    async job(id: string): Promise<InstallJob> {
        return InstallJob.parse(await this.json('GET', `/installs/${encodeURIComponent(id)}`));
    }

    /** What is on the card. A read of the core's own state: it starts nothing. protocol.md § 3. */
    async residency(): Promise<ResidencyDetail> {
        return ResidencyDetail.parse(await this.json('GET', '/residency'));
    }

    /** Free a model now. `terminate` is the only mode that gets the whole card back. § 3. */
    async unload(engine: string, mode: 'terminate' | 'unload' = 'terminate'): Promise<EngineSummary> {
        const query = mode === 'terminate' ? '' : `?mode=${mode}`;
        return EngineSummary.parse(await this.json('POST', `/engines/${encodeURIComponent(engine)}/unload${query}`));
    }

    /** Every setting, where each came from, and what waits for a restart. Never the token. § 10. */
    async settings(): Promise<Settings> {
        return Settings.parse(await this.json('GET', '/settings'));
    }

    /** Change some settings; `null` clears one. Answers every setting as it stands after. § 10. */
    async updateSettings(patch: SettingsPatch): Promise<Settings> {
        return Settings.parse(await this.json('PATCH', '/settings', patch));
    }

    /**
     * Stream a job's events to `onEvent` until the job ends, and return it as it ended.
     *
     * The job belongs to the server and outlives the connection, so a stream that breaks says nothing
     * about it: an install behind a proxy that reloaded used to be reported as failed while it went on
     * to succeed. A dropped stream is reopened from the last event seen, and the job itself is read
     * each time, because that is what says how it ended when its last event was missed. § 10.
     */
    async follow(id: string, onEvent: (event: FeedEvent) => void, { onDrop }: FollowOptions = {}): Promise<InstallJob> {
        const seen: { lastEventId?: number } = {};
        let ended = false;
        let connected = false;
        let failures = 0;
        for (;;) {
            try {
                // Not reopened once the last event has arrived: nothing would follow it, and the core
                // holds a finished job's stream open.
                if (!ended) {
                    ended = await this.stream(id, seen, onEvent, () => {
                        connected = true;
                        failures = 0;
                    });
                }
                const job = await this.job(id);
                if (ended || isFinished(job)) return job;
                failures = 0;
            } catch (error) {
                // Jobs live in memory, and one running at shutdown is stopped. § 10.
                if (connected && error instanceof ManagementError && error.status === 404) {
                    throw new JobLost(
                        'the server restarted and no longer knows this job. If it was still running it was stopped, so run this again',
                        {
                            cause: error,
                        },
                    );
                }
                if (!isTransient(error)) throw error;
                failures += 1;
                if (failures >= this.reconnect.attempts) {
                    throw new JobLost(
                        `lost touch with ${this.base} while following job ${id}. It may still be running there: GET ${this.base}/installs/${id} says how it ended`,
                        { cause: error },
                    );
                }
            }
            if (!ended) onDrop?.();
            await setTimeout(this.reconnect.delayMs);
        }
    }

    /** One connection to a job's events. Whether the job's last one arrived before it closed. */
    private async stream(id: string, seen: { lastEventId?: number }, onEvent: (event: FeedEvent) => void, onOpen: () => void): Promise<boolean> {
        const controller = new AbortController();
        const response = await this.send('GET', `/installs/${encodeURIComponent(id)}/events`, {
            signal: controller.signal,
            ...(seen.lastEventId === undefined ? {} : { headers: { 'last-event-id': String(seen.lastEventId) } }),
        });
        if (response.body === null) throw new ManagementError('the events stream had no body', undefined, response.status);
        onOpen();

        const frames = new SseFrames();
        const decoder = new TextDecoder();
        const reader = response.body.getReader();
        try {
            for (;;) {
                // Only the read is a network failure. One thrown by `onEvent` or by a frame that does
                // not parse is a bug, and asking again would repeat it.
                const { done, value } = await reader.read().catch((error: unknown) => {
                    throw new ServerUnreachable(this.base, { cause: error });
                });
                if (done) return false;
                for (const frame of frames.push(decoder.decode(value, { stream: true }))) {
                    // The resume point fell out of the replay buffer, and the last event may have gone
                    // with it, so waiting for one here could wait for ever. § 10.
                    if (frame.event === 'resync' && isFinished(await this.job(id))) return true;
                    if (frame.event !== 'server.feed' || frame.data === undefined) continue;
                    const event = FeedEvent.parse(JSON.parse(frame.data));
                    seen.lastEventId = event.id;
                    onEvent(event);
                    if (isFinal(event)) return true;
                }
            }
        } finally {
            controller.abort();
        }
    }

    private async json(method: string, path: string, body?: unknown): Promise<unknown> {
        const response = await this.send(method, path, { body });
        return response.json();
    }

    private async send(
        method: string,
        path: string,
        { body, signal, headers: extra }: { body?: unknown; signal?: AbortSignal; headers?: Record<string, string> } = {},
    ): Promise<Response> {
        const headers: Record<string, string> = { ...extra };
        // A form's type carries the boundary only `fetch` knows, so it is left to say it.
        const form = body instanceof FormData;
        if (body !== undefined && !form) headers['content-type'] = 'application/json';
        if (this.token !== undefined && this.token !== '') headers.authorization = `Bearer ${this.token}`;

        let response: Response;
        try {
            response = await fetch(`${this.base}${path}`, {
                method,
                headers,
                ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }),
                ...(signal === undefined ? {} : { signal }),
            });
        } catch (error) {
            throw new ServerUnreachable(this.base, { cause: error });
        }

        // The page's server hands its index.html to any path it does not know, so a `--server` that
        // named the page got a 200 and "Unexpected token '<'". A gateway's error is HTML as well and
        // the address is not what is wrong there, so only the answers a page's server gives count.
        const html = response.headers.get('content-type')?.includes('text/html') === true;
        if (html && (response.ok || response.status === 404 || response.status === 405)) {
            await response.body?.cancel();
            throw new WebPageAnswered(this.base);
        }

        if (!response.ok) {
            const parsed = (await response.json().catch(() => undefined)) as
                { error?: { code?: string; message?: string; acceptLicense?: string } } | undefined;
            throw new ManagementError(
                parsed?.error?.message ?? `${method} ${path} answered ${response.status}`,
                parsed?.error?.code,
                response.status,
                parsed?.error?.acceptLicense,
            );
        }
        return response;
    }
}
