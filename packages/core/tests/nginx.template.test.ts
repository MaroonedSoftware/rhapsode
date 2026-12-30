import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * The image's proxy, which the core trusts for what a request looked like before it arrived. Read as
 * text because nothing here runs nginx; `scripts/docker.smoke.mjs` asks a real one the same things.
 */
const template = readFileSync(new URL('../../../docker/server/nginx.conf.template', import.meta.url), 'utf8');

describe('the image’s nginx', () => {
    it('tells the core which name the browser asked for, since it attaches the token itself', () => {
        // Without it every page looks like a caller holding the token. protocol.md § 10.
        expect(template).toMatch(/proxy_set_header X-Forwarded-Host \$http_host;/);
    });
});
