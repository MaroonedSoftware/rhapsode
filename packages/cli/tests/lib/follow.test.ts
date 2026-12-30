import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import type { FeedEvent, InstallJob } from '@rhapsode/contract';
import { afterEach, describe, expect, it } from 'vitest';

import { follow, type Ui } from '../../src/lib/job.ui.js';
import { JobLost, ManagementClient, ManagementError } from '../../src/lib/management.client.js';

/** Quick enough for a test, and the count still matters: it is what ends a follow of a dead server. */
const RECONNECT = { delayMs: 5, attempts: 3 };

const running: InstallJob = { id: 'j1', engine: 'tone', kind: 'install', state: 'running', createdAt: '2026-12-30T12:00:00.000Z' };
const succeeded: InstallJob = { ...running, state: 'succeeded', step: 'register' };

const frame = (id: number, event: Partial<FeedEvent>) =>
    `id: ${id}\nevent: server.feed\ndata: ${JSON.stringify({ id, ts: '2026-12-30T12:00:00.000Z', source: 'install', level: 'info', ...event })}\n\n`;
const log = (id: number, message: string) => frame(id, { kind: 'log', message });
const done = (id: number) => frame(id, { kind: 'progress', progress: { phase: 'register', index: 4, total: 4, status: 'done' } });

describe('following a job whose stream breaks', () => {
    let server: Server | undefined;

    afterEach(() => {
        server?.closeAllConnections();
        server?.close();
        server = undefined;
    });

    type Stream = (response: ServerResponse, request: IncomingMessage) => void;

    /** A core that answers each connection to the events with the next of `streams`, and the job with `job()`. */
    async function serve(job: () => InstallJob | undefined, ...streams: Stream[]) {
        const resumedFrom: (string | undefined)[] = [];
        server = createServer((request, response) => {
            if (request.url === '/installs/j1/events') {
                resumedFrom.push(request.headers['last-event-id'] as string | undefined);
                const stream = streams[resumedFrom.length - 1];
                if (stream !== undefined) return stream(response, request);
            }
            const found = request.url === '/installs/j1' ? job() : undefined;
            response.writeHead(found === undefined ? 404 : 200, { 'content-type': 'application/json' });
            response.end(JSON.stringify(found ?? { error: { code: 'bad_request', message: 'no install job "j1"', retryable: false } }));
        });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('no port');
        return { client: new ManagementClient(`http://127.0.0.1:${address.port}`, undefined, RECONNECT), resumedFrom };
    }

    const open = (response: ServerResponse) => response.writeHead(200, { 'content-type': 'text/event-stream' });
    /** Sends `text`, then loses the connection as a network does: no end to the body. */
    const breaksAfter =
        (text: string): Stream =>
        response => {
            open(response).write(text, () => setTimeout(() => response.destroy(), 5));
        };
    const closesAfter =
        (text: string): Stream =>
        response =>
            void open(response).end(text);
    const staysOpenAfter =
        (text: string): Stream =>
        response =>
            void open(response).write(text);

    const collect = () => {
        const lines: string[] = [];
        return { lines, onEvent: (event: FeedEvent) => void (event.message === undefined || lines.push(event.message)) };
    };

    it('reopens it from the last event seen, and hears the end', async () => {
        let job = running;
        const { client, resumedFrom } = await serve(
            () => job,
            breaksAfter(log(7, 'one') + log(8, 'two')),
            (response, request) => {
                job = succeeded;
                staysOpenAfter(log(9, 'three') + done(10))(response, request);
            },
        );
        const { lines, onEvent } = collect();
        let drops = 0;

        const finished = await client.follow('j1', onEvent, { onDrop: () => (drops += 1) });

        expect(finished.state).toBe('succeeded');
        expect(lines).toEqual(['one', 'two', 'three']);
        expect(resumedFrom).toEqual([undefined, '8']);
        expect(drops).toBe(1);
    });

    it('does not take a server that closed first for the job’s end while it is still running', async () => {
        let job = running;
        const { client, resumedFrom } = await serve(
            () => job,
            closesAfter(log(1, 'one')),
            (response, request) => {
                job = succeeded;
                staysOpenAfter(done(2))(response, request);
            },
        );

        expect((await client.follow('j1', () => {})).state).toBe('succeeded');
        expect(resumedFrom).toHaveLength(2);
    });

    it('answers from the job when it ended while nobody was listening', async () => {
        const { client, resumedFrom } = await serve(() => succeeded, closesAfter(log(1, 'one')));

        expect((await client.follow('j1', () => {})).state).toBe('succeeded');
        expect(resumedFrom).toHaveLength(1);
    });

    it('reads the job on a resync, since its last event may be what was lost', async () => {
        const { client } = await serve(() => succeeded, breaksAfter(log(1, 'one')), staysOpenAfter('event: resync\ndata: {}\n\n'));

        expect((await client.follow('j1', () => {})).state).toBe('succeeded');
    });

    it('says a restarted server has forgotten the job, rather than that it failed', async () => {
        // No second stream: the restarted server answers it as it does any job it does not know.
        const { client } = await serve(() => undefined, breaksAfter(log(1, 'one')));

        const lost = await client.follow('j1', () => {}).catch((error: unknown) => error);
        expect(lost).toBeInstanceOf(JobLost);
        expect((lost as Error).message).toContain('restarted');
    });

    it('passes on a refusal of a job that was never there', async () => {
        const { client } = await serve(() => undefined);

        await expect(client.follow('j1', () => {})).rejects.toBeInstanceOf(ManagementError);
    });

    it('gives up on a server that stays away, saying the job may still be running', async () => {
        const { client } = await serve(
            () => running,
            response => {
                server!.close();
                breaksAfter(log(1, 'one'))(response, undefined as never);
            },
        );

        const lost = await client.follow('j1', () => {}).catch((error: unknown) => error);
        expect(lost).toBeInstanceOf(JobLost);
        expect((lost as Error).message).toContain('may still be running');
    });

    it('does not ask again for what a listener threw', async () => {
        const { client, resumedFrom } = await serve(() => running, staysOpenAfter(log(1, 'one')));

        await expect(
            client.follow('j1', () => {
                throw new Error('a bug');
            }),
        ).rejects.toThrow('a bug');
        expect(resumedFrom).toHaveLength(1);
    });
});

describe('showing a job that could not be followed', () => {
    it('stops the spinner without calling the job failed, and leaves the reason to the caller', async () => {
        const said: string[] = [];
        const stopped: string[] = [];
        const say = (message: string) => void said.push(message);
        const ui: Ui = {
            info: say,
            warn: say,
            error: say,
            success: say,
            confirm: async () => true,
            progress: () => ({ step: () => {}, line: () => {}, stop: message => void stopped.push(message) }),
        };
        const lost = new JobLost('lost touch');
        const api = { follow: async () => Promise.reject(lost) } as unknown as ManagementClient;

        await expect(follow(api, running, 'Installing Tone', ui)).rejects.toBe(lost);
        expect(stopped).toEqual(['Installing Tone: stopped following it']);
        expect(said).toEqual([]);
    });
});
