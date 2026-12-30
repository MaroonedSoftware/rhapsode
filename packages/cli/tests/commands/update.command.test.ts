import { describe, expect, it } from 'vitest';

import { statusCode } from '../../src/commands/update.command.js';

describe('update --exit-code', () => {
    it('is 0 only when the server knows nothing is behind', () => {
        expect(statusCode({ check: 'ok', updateAvailable: false }, 0)).toBe(0);
    });

    it('is 2 when a release is out or an engine is behind', () => {
        expect(statusCode({ check: 'ok', updateAvailable: true }, 0)).toBe(2);
        expect(statusCode({ check: 'ok', updateAvailable: false }, 1)).toBe(2);
    });

    it.each(['failed', 'pending'] as const)('is 1 when the check is %s, which is not up to date', check => {
        expect(statusCode({ check }, 0)).toBe(1);
        // What is known to be behind is still behind.
        expect(statusCode({ check }, 1)).toBe(2);
    });

    it('is 0 with the check turned off, which the operator chose', () => {
        expect(statusCode({ check: 'off' }, 0)).toBe(0);
    });
});
