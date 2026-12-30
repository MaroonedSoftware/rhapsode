import { describe, expect, it } from 'vitest';

import * as client from '../../src/lib/management.client.js';
import { uninstall } from '../../src/lib/uninstall.js';
import { fakeUi } from './fake.ui.js';

function api(refusal?: Error) {
    const removed: string[] = [];
    const fake = {
        uninstall: async (engine: string) => {
            if (refusal !== undefined) throw refusal;
            removed.push(engine);
        },
    } as unknown as client.ManagementClient;
    return { fake, removed };
}

describe('uninstall', () => {
    it('says what goes and what stays before it asks, and removes the engine on a yes', async () => {
        const { ui, asked } = fakeUi(true);
        const { fake, removed } = api();

        expect(await uninstall(fake, client, ui, 'tone')).toBe(0);
        expect(asked.join()).toMatch(/virtualenv deleted.*weights stay/);
        expect(removed).toEqual(['tone']);
    });

    it('removes nothing without a yes, and says which flag gives one', async () => {
        const { ui, said } = fakeUi(false);
        const { fake, removed } = api();

        expect(await uninstall(fake, client, ui, 'tone')).toBe(1);
        expect(removed).toEqual([]);
        expect(said.join()).toContain('--yes');
    });

    it.each([`"tone" is configured in the operator's config file; remove it there`, 'tone already has a job running'])(
        'passes on the server’s refusal as it was worded: %s',
        async message => {
            const { ui, said } = fakeUi(true);

            expect(await uninstall(api(new client.ManagementError(message, 'conflict', 409)).fake, client, ui, 'tone')).toBe(1);
            expect(said).toEqual([message]);
        },
    );
});
