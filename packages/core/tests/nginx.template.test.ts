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

    it('forbids framing on every response, errors and the proxy’s included', () => {
        const lines = template.split('\n').map(line => line.trim());
        const headers = lines.filter(line => line.startsWith('add_header'));
        // `always`, or nginx leaves them off a 403, and none in a location, which would drop the rest there.
        expect(headers).toEqual([`add_header Content-Security-Policy "frame-ancestors 'none'" always;`, 'add_header X-Frame-Options DENY always;']);
        expect(lines.indexOf(headers.at(-1)!)).toBeLessThan(lines.findIndex(line => line.startsWith('location ')));
    });
});
