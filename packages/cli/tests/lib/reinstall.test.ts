import type { CatalogEntry, InstallJob } from '@rhapsode/contract';
import { describe, expect, it } from 'vitest';

import type { Ui } from '../../src/lib/job.ui.js';
import * as client from '../../src/lib/management.client.js';
import { reinstallOne, skipReason } from '../../src/lib/reinstall.js';

describe('a reinstall the server wants a licence for', () => {
    const entry = (weights: string): CatalogEntry => ({
        id: 'research',
        displayName: 'Research',
        license: { code: 'MIT', weights, weightsCommercialUse: true },
        package: 'rhapsode-engine-research',
        installed: 'yes',
        managed: true,
    });
    const job: InstallJob = { id: 'j1', engine: 'research', kind: 'reinstall', state: 'succeeded', createdAt: '2026-12-30T12:00:00.000Z' };

    function fakes(refusal: client.ManagementError, answer: boolean) {
        const sent: (string | undefined)[] = [];
        const said: string[] = [];
        const api = {
            reinstall: async (_id: string, accept?: string) => {
                sent.push(accept);
                if (accept === undefined) throw refusal;
                return job;
            },
            catalog: async () => [entry('Apache-2.0')],
            follow: async () => job,
        } as unknown as client.ManagementClient;
        const say = (message: string) => void said.push(message);
        const ui: Ui = {
            info: say,
            warn: say,
            error: say,
            success: say,
            confirm: async () => answer,
            progress: () => ({ step: () => {}, line: () => {}, stop: () => {} }),
        };
        return { api, ui, sent, said };
    }
    // Worded as no server words it, because the sentence is not what is read.
    const refusal = new client.ManagementError('terms have changed', 'bad_request', 400, 'Apache-2.0');

    it('shows the licence, asks, and accepts it by name', async () => {
        const { api, ui, sent, said } = fakes(refusal, true);

        expect(await reinstallOne(api, client, ui, entry('Apache-2.0'))).toBe(0);
        expect(sent).toEqual([undefined, 'Apache-2.0']);
        expect(said.join()).toContain('weights Apache-2.0');
    });

    it('shows the licence the server named, not one from a catalog read before an upgrade', async () => {
        const { api, ui, sent, said } = fakes(refusal, true);

        await reinstallOne(api, client, ui, entry('MIT'));
        expect(said.join()).toContain('weights Apache-2.0');
        expect(sent).toEqual([undefined, 'Apache-2.0']);
    });

    it('accepts nothing for somebody who said no', async () => {
        const { api, ui, sent } = fakes(refusal, false);

        expect(await reinstallOne(api, client, ui, entry('Apache-2.0'))).toBe(1);
        expect(sent).toEqual([undefined]);
    });

    it('passes on any other refusal', async () => {
        const other = new client.ManagementError('no such query ?accept=', 'bad_request', 400);
        const { api, ui } = fakes(other, true);

        await expect(reinstallOne(api, client, ui, entry('MIT'))).rejects.toBe(other);
    });
});

describe('what a reinstall of everything skipped', () => {
    it('says how to accept a licence again, for the one skip a person has to act on', () => {
        expect(skipReason({ engine: 'research', reason: 'licence' })).toContain('pnpm wizard reinstall research');
    });

    it('names the engine and the reason for the others', () => {
        expect(skipReason({ engine: 'tone', reason: 'busy' })).toMatch(/^tone .*already has a job/);
        expect(skipReason({ engine: 'gone', reason: 'uncatalogued' })).toMatch(/^gone .*catalog no longer has it/);
    });
});
