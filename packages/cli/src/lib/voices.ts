import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';

import type { Capabilities, Voice } from '@rhapsode/contract';

import { columns } from './columns.js';
import { reportFailure, type Ui } from './job.ui.js';
import type { ManagementClient } from './management.client.js';

type Client = typeof import('./management.client.js');

/** The server's cap, so a clip that will be refused is refused before 25 MB of it is sent. § 7. */
export const MAX_REFERENCE_BYTES = 25 * 1024 * 1024;

/**
 * Whether to try a voice from a file. Yes unless every variant says no: one that says nothing is a
 * worker older than the claim, and it refuses a clone it cannot make anyway. § 4.
 */
export const mayClone = ({ variants, current }: Capabilities): boolean => {
    const claims = Object.values(variants).map(variant => (variant.cloning ?? current?.cloning)?.supported);
    return claims.length === 0 || claims.some(supported => supported !== false);
};

/** Whether any variant mixes voices. Absent means no, the other way round from cloning. § 4. */
export const mayBlend = ({ variants, current }: Capabilities): boolean =>
    current?.blending?.supported === true || Object.values(variants).some(variant => variant.blending?.supported === true);

/** One header and a row per voice. The tags are what say which were made here and can be deleted. */
export const voiceTable = (voices: Voice[]): string[] =>
    columns([['ID', 'LABEL', 'TAGS'], ...voices.map(voice => [voice.id, voice.label, voice.tags?.join(', ') ?? ''])]);

export async function listVoices(api: ManagementClient, client: Client, ui: Ui, engine: string): Promise<number> {
    try {
        const voices = await api.voices(engine);
        if (voices.length === 0) ui.info(`${engine} has no voices to list. It speaks in its default.`);
        else for (const line of voiceTable(voices)) ui.info(line);
        return 0;
    } catch (error) {
        reportFailure(error, client, ui);
        return 1;
    }
}

export interface Named {
    id: string;
    label?: string;
}

/** Make a voice from a file: a recording for most engines, a style vector for Kokoro. § 7. */
export async function cloneVoice(
    api: ManagementClient,
    client: Client,
    ui: Ui,
    engine: string,
    { path, transcript, ...named }: Named & { path: string; transcript?: string },
): Promise<number> {
    let size: number;
    try {
        const found = await stat(path);
        if (!found.isFile()) {
            ui.error(`${path} is not a file.`);
            return 1;
        }
        size = found.size;
    } catch (error) {
        ui.error(`${path} could not be read: ${(error as Error).message}`);
        return 1;
    }
    if (size > MAX_REFERENCE_BYTES) {
        ui.error(`${path} is ${(size / 1024 / 1024).toFixed(1)} MB, and a reference is limited to 25 MB.`);
        return 1;
    }

    try {
        if (!mayClone(await api.capabilities(engine))) {
            ui.error(`${engine} does not make voices from a file.`);
            return 1;
        }
        // Read whole rather than streamed: a stream goes out with no Content-Length, which the core
        // refuses, and the cap above is what it can cost.
        const reference = new File([await readFile(path)], basename(path));
        const voice = await api.createVoice(engine, { ...named, reference, ...(transcript === undefined ? {} : { transcript }) });
        ui.success(`${engine} has a new voice, "${voice.id}" (${voice.label}).`);
        return 0;
    } catch (error) {
        reportFailure(error, client, ui);
        return 1;
    }
}

/** Mix a voice from others the engine has. Resolved once, so changing a part later does not change it. § 7. */
export async function blendVoice(
    api: ManagementClient,
    client: Client,
    ui: Ui,
    engine: string,
    { recipe, ...named }: Named & { recipe: string },
): Promise<number> {
    try {
        if (!mayBlend(await api.capabilities(engine))) {
            ui.error(`${engine} does not blend voices.`);
            return 1;
        }
        const voice = await api.createVoice(engine, { ...named, blend: recipe });
        ui.success(`${engine} has a new voice, "${voice.id}" (${voice.label}).`);
        return 0;
    } catch (error) {
        reportFailure(error, client, ui);
        return 1;
    }
}

/** Delete a voice somebody made. The reference goes with it and the server has no other copy, so it asks. */
export async function deleteVoice(api: ManagementClient, client: Client, ui: Ui, engine: string, voice: string): Promise<number> {
    try {
        if (!(await ui.confirm(`Delete "${voice}" from ${engine}? The server keeps no copy of it.`, false))) {
            ui.warn('Not deleted. `--yes` deletes without asking.');
            return 1;
        }
        await api.deleteVoice(engine, voice);
        ui.success(`"${voice}" was deleted from ${engine}.`);
        return 0;
    } catch (error) {
        reportFailure(error, client, ui);
        return 1;
    }
}
