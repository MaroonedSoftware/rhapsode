import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Capabilities } from '@rhapsode/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as client from '../../src/lib/management.client.js';
import { blendVoice, cloneVoice, deleteVoice, listVoices, MAX_REFERENCE_BYTES, mayBlend, mayClone, voiceTable } from '../../src/lib/voices.js';
import { fakeUi } from './fake.ui.js';

const variant = { cues: [], deliveries: [], dials: {} };
const made = { id: 'mine', label: 'Mine', spec: 'mine@1', tags: ['cloned'] };

/** As much of a capability document as these read. */
const document = (variants: Record<string, object>, current?: object) => ({ variants, current }) as unknown as Capabilities;

describe('what an engine’s capabilities allow', () => {
    it('tries a clone unless every variant says no, since an older worker says nothing', () => {
        expect(mayClone(document({ a: {} }))).toBe(true);
        expect(mayClone(document({ a: { cloning: { supported: false } }, b: { cloning: { supported: true } } }))).toBe(true);
        expect(mayClone(document({ a: { cloning: { supported: false } } }))).toBe(false);
        expect(mayClone(document({ a: {} }, { cloning: { supported: false } }))).toBe(false);
    });

    it('blends only where something says so', () => {
        expect(mayBlend(document({ a: {} }))).toBe(false);
        expect(mayBlend(document({ a: { blending: { supported: true } } }))).toBe(true);
        expect(mayBlend(document({ a: {} }, { blending: { supported: true } }))).toBe(true);
    });
});

it('lists a voice with the tags that say whether it can be deleted', () => {
    expect(voiceTable([{ id: 'a', label: 'Built in', spec: 'a@1' }, made])).toEqual([
        'ID    LABEL     TAGS',
        'a     Built in',
        'mine  Mine      cloned',
    ]);
});

describe('the voice commands against a server', () => {
    let dir: string;
    let server: Server;
    let api: client.ManagementClient;
    let requests: { line: string; headers: Record<string, unknown>; form?: FormData }[];
    let capabilities: object;
    let refusal: { status: number; code: string; message: string } | undefined;

    beforeEach(async () => {
        dir = mkdtempSync(join(tmpdir(), 'rh-voices-'));
        requests = [];
        refusal = undefined;
        capabilities = {
            contract: 1,
            engine: { id: 'tone', displayName: 'Tone', adapterVersion: '0.0.1' },
            license: { code: 'MIT', weights: 'MIT', weightsCommercialUse: true },
            device: { type: 'cpu', name: 'cpu' },
            formats: ['wav'],
            variants: { plain: { ...variant, cloning: { supported: true }, blending: { supported: true } } },
        };
        server = createServer(async (request, response) => {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(chunk as Buffer);
            const type = request.headers['content-type'];
            requests.push({
                line: `${request.method} ${request.url}`,
                headers: request.headers,
                ...(type?.startsWith('multipart/') === true
                    ? { form: await new Response(Buffer.concat(chunks), { headers: { 'content-type': type } }).formData() }
                    : {}),
            });
            const answer = (status: number, body?: unknown) => {
                response.writeHead(status, { 'content-type': 'application/json' });
                response.end(body === undefined ? undefined : JSON.stringify(body));
            };
            if (request.url?.endsWith('/capabilities') === true) return answer(200, capabilities);
            if (refusal !== undefined) return answer(refusal.status, { error: { ...refusal, retryable: false } });
            if (request.method === 'GET') return answer(200, [made]);
            return request.method === 'POST' ? answer(201, made) : answer(204);
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('no port');
        api = new client.ManagementClient(`http://127.0.0.1:${address.port}`, 'a-token');
    });

    afterEach(() => {
        server.close();
        rmSync(dir, { recursive: true, force: true });
    });

    function clip(): string {
        const path = join(dir, 'clip.wav');
        writeFileSync(path, 'RIFF');
        return path;
    }
    const create = () => requests.find(request => request.line === 'POST /engines/tone/voices');

    it('lists', async () => {
        const { ui, said } = fakeUi(false);

        expect(await listVoices(api, client, ui, 'tone')).toBe(0);
        expect(said.join('\n')).toContain('mine');
    });

    it('clones with the form the page sends, whole and with a length', async () => {
        const { ui, said } = fakeUi(false);

        expect(await cloneVoice(api, client, ui, 'tone', { id: 'mine', label: 'Mine', path: clip(), transcript: 'Hello.' })).toBe(0);

        const { form, headers } = create()!;
        expect([form!.get('id'), form!.get('label'), form!.get('transcript'), form!.has('blend')]).toEqual(['mine', 'Mine', 'Hello.', false]);
        const reference = form!.get('reference') as File;
        expect([reference.name, await reference.text()]).toEqual(['clip.wav', 'RIFF']);
        // The core answers a body with no length 411.
        expect(Number(headers['content-length'])).toBeGreaterThan(0);
        expect(headers.authorization).toBe('Bearer a-token');
        expect(said.join()).toContain('"mine"');
    });

    it('sends nothing for a file that is missing or over the cap', async () => {
        const { ui, said } = fakeUi(false);
        const path = clip();
        truncateSync(path, MAX_REFERENCE_BYTES + 1);

        expect(await cloneVoice(api, client, ui, 'tone', { id: 'mine', path })).toBe(1);
        expect(await cloneVoice(api, client, ui, 'tone', { id: 'mine', path: join(dir, 'absent.wav') })).toBe(1);
        expect(requests).toEqual([]);
        expect(said[0]).toContain('limited to 25 MB');
    });

    it('blends with a recipe and no file', async () => {
        const { ui } = fakeUi(false);

        expect(await blendVoice(api, client, ui, 'tone', { id: 'mine', recipe: 'a(2)+b' })).toBe(0);
        expect([create()!.form!.get('blend'), create()!.form!.has('reference')]).toEqual(['a(2)+b', false]);
    });

    it('asks an engine for neither when its capabilities say it does neither', async () => {
        capabilities = { ...capabilities, variants: { plain: { ...variant, cloning: { supported: false } } } };
        const { ui, said } = fakeUi(false);

        expect(await cloneVoice(api, client, ui, 'tone', { id: 'mine', path: clip() })).toBe(1);
        expect(await blendVoice(api, client, ui, 'tone', { id: 'mine', recipe: 'a+b' })).toBe(1);
        expect(create()).toBeUndefined();
        expect(said).toEqual(['tone does not make voices from a file.', 'tone does not blend voices.']);
    });

    it('deletes on a yes, and on nothing else', async () => {
        expect(await deleteVoice(api, client, fakeUi(false).ui, 'tone', 'mine')).toBe(1);
        expect(requests).toEqual([]);

        expect(await deleteVoice(api, client, fakeUi(true).ui, 'tone', 'mine')).toBe(0);
        expect(requests.map(request => request.line)).toEqual(['DELETE /engines/tone/voices/mine']);
    });

    it('passes on the server’s refusal', async () => {
        refusal = { status: 422, code: 'unsupported', message: '"low" is a built-in voice and cannot be deleted' };
        const { ui, said } = fakeUi(true);

        expect(await deleteVoice(api, client, ui, 'tone', 'low')).toBe(1);
        expect(said).toEqual([refusal.message]);
    });
});
