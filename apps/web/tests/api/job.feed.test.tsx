import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { InstallJob } from '@maroonedsoftware/rhapsode-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REOPEN_MS, useJobFeed } from '../../src/api/job.feed';
import { FakeEventSource } from '../utils/event.source';
import { createTestQueryClient } from '../utils/render';

const api = vi.hoisted(() => ({ installJob: vi.fn() }));
vi.mock('../../src/api/client', () => ({ BASE_URL: '/api', sdk: { public: api } }));

const job = (state: InstallJob['state']): InstallJob => ({
    id: 'j1',
    engine: 'chatterbox',
    kind: 'install',
    state,
    createdAt: '2026-12-30T12:00:00.000Z',
});

describe('useJobFeed when its stream is closed for good', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        FakeEventSource.install();
        api.installJob.mockReset();
        api.installJob.mockResolvedValue({ status: 200, data: job('running') });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    const follow = () => {
        const queryClient = createTestQueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
        return renderHook(() => useJobFeed('j1'), { wrapper });
    };
    const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

    it('leaves a dropped connection to the browser, which reopens it', async () => {
        follow();
        act(() => FakeEventSource.latest().drop());
        await wait(REOPEN_MS * 2);

        expect(api.installJob).not.toHaveBeenCalled();
        expect(FakeEventSource.opened).toHaveLength(1);
    });

    it('opens another while the job is running, and draws no line twice', async () => {
        const { result } = follow();
        act(() => {
            FakeEventSource.latest().emit({ kind: 'log', message: 'one' });
            FakeEventSource.latest().refuse();
        });
        await wait(REOPEN_MS);
        expect(FakeEventSource.opened).toHaveLength(2);

        // The core replays the job from its start: line one again, then what was missed.
        act(() => {
            FakeEventSource.latest().emit({ kind: 'log', message: 'one' });
            FakeEventSource.latest().emit({ kind: 'log', message: 'two' });
        });
        expect(result.current.lines).toEqual(['one', 'two']);
    });

    it('keeps asking while the core is away, and follows the job once it is back', async () => {
        api.installJob.mockRejectedValue(new TypeError('fetch failed'));
        follow();
        act(() => FakeEventSource.latest().refuse());
        await wait(REOPEN_MS);
        expect(api.installJob).toHaveBeenCalledTimes(2);
        expect(FakeEventSource.opened).toHaveLength(1);

        api.installJob.mockResolvedValue({ status: 200, data: job('running') });
        await wait(REOPEN_MS * 2);
        expect(FakeEventSource.opened).toHaveLength(2);
    });

    it('stops at a finished job, and at a refusal', async () => {
        for (const answer of [
            { status: 200, data: job('failed') },
            { status: 404, data: { error: { code: 'bad_request', message: 'no install job "j1"', retryable: false } } },
        ]) {
            FakeEventSource.install();
            api.installJob.mockResolvedValue(answer);
            const { unmount } = follow();
            act(() => FakeEventSource.latest().refuse());
            await wait(REOPEN_MS * 2);
            expect(FakeEventSource.opened).toHaveLength(1);
            unmount();
        }
    });

    it('opens nothing after the panel has gone', async () => {
        const { unmount } = follow();
        act(() => FakeEventSource.latest().refuse());
        unmount();
        await wait(REOPEN_MS * 2);

        expect(FakeEventSource.opened).toHaveLength(1);
    });
});
