import { wizard, type CliContext, type CommandModule } from '@maroonedsoftware/johnny5';

import { interactiveUi, plainUi } from '../lib/job.ui.js';
import type { ManagementClient } from '../lib/management.client.js';
import { serverApi } from '../lib/server.api.js';
import { blendVoice, cloneVoice, deleteVoice, listVoices } from '../lib/voices.js';

type Client = typeof import('../lib/management.client.js');

interface ServerOptions {
    server?: string;
    token?: string;
}

const SERVER = [
    { flags: '--server <url>', description: 'The server to ask. Default: 127.0.0.1 on the configured port', envVar: 'RHAPSODE_SERVER' },
    { flags: '--token <token>', description: 'management.token, for a server on another machine', envVar: 'RHAPSODE_MANAGEMENT_TOKEN' },
];
const ENGINE = { name: 'engine', description: 'An installed engine id, such as chatterbox', required: true };
const LABEL = { flags: '--label <label>', description: 'What lists call it. Default: the engine decides' };
const NEW_ID = { name: 'id', description: 'The new voice’s id: letters, digits, - and _. One that exists is replaced', required: true };

async function withServer(opts: ServerOptions, ctx: CliContext, use: (api: ManagementClient, client: Client) => Promise<number>): Promise<number> {
    let client: Client;
    try {
        client = await import('../lib/management.client.js');
    } catch {
        ctx.logger.error('the packages are not built. Run `pnpm build`, start the server, and try again.');
        return 1;
    }
    return use(await serverApi(ctx, opts, client), client);
}

/** `pnpm wizard voices list <engine>`. Starts the engine's worker if it is not running, and loads no model. */
export const voicesList: CommandModule<ServerOptions> = {
    description: 'List an engine’s voices',
    args: [ENGINE],
    options: SERVER,
    run: (opts, ctx, args) => withServer(opts, ctx, (api, client) => listVoices(api, client, plainUi(ctx, false), args[0]!)),
};

interface CloneOptions extends ServerOptions {
    label?: string;
    transcript?: string;
}

/** `pnpm wizard voices clone <engine> <id> <file>`. */
export const voicesClone: CommandModule<CloneOptions> = {
    description: 'Make a voice from a file: a clip of one person speaking or, for an engine such as kokoro, a style vector',
    args: [ENGINE, NEW_ID, { name: 'file', description: 'The reference, at most 25 MB', required: true }],
    options: [
        LABEL,
        { flags: '--transcript <words>', description: 'What is said in the clip, word for word. Some engines need it to clone' },
        ...SERVER,
    ],
    run: ({ label, transcript, ...opts }, ctx, args) =>
        withServer(opts, ctx, (api, client) =>
            cloneVoice(api, client, plainUi(ctx, false), args[0]!, { id: args[1]!, path: args[2]!, label, transcript }),
        ),
};

/** `pnpm wizard voices blend <engine> <id> <recipe>`. */
export const voicesBlend: CommandModule<ServerOptions & { label?: string }> = {
    description: 'Mix a voice from others the engine has',
    args: [ENGINE, NEW_ID, { name: 'recipe', description: 'Voices with optional weights, quoted: "af_bella(2)+af_sky(1)"', required: true }],
    options: [LABEL, ...SERVER],
    run: ({ label, ...opts }, ctx, args) =>
        withServer(opts, ctx, (api, client) => blendVoice(api, client, plainUi(ctx, false), args[0]!, { id: args[1]!, recipe: args[2]!, label })),
};

/** `pnpm wizard voices delete <engine> <voice>`. */
export const voicesDelete: CommandModule<ServerOptions & { yes?: boolean }> = {
    description: 'Delete a voice somebody made',
    args: [ENGINE, { name: 'voice', description: 'The voice’s id, as `voices list` shows it', required: true }],
    options: [...SERVER, { flags: '-y, --yes', description: 'Delete without asking', type: 'boolean' }],
    run: (opts, ctx, args) =>
        withServer(opts, ctx, (api, client) => {
            const [engine, voice] = args as [string, string];
            if (!ctx.isInteractive()) return deleteVoice(api, client, plainUi(ctx, opts.yes === true), engine, voice);
            return wizard(ctx, { title: 'rhapsode voices delete' }, w =>
                deleteVoice(api, client, interactiveUi(w, opts.yes === true), engine, voice),
            );
        }),
};
