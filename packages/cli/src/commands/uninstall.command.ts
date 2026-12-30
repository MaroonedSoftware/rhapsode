import { wizard, type CommandModule } from '@maroonedsoftware/johnny5';

import { interactiveUi, plainUi } from '../lib/job.ui.js';
import { serverApi } from '../lib/server.api.js';
import { uninstall } from '../lib/uninstall.js';

type Client = typeof import('../lib/management.client.js');

interface UninstallOptions {
    server?: string;
    token?: string;
    yes?: boolean;
}

/** `pnpm wizard uninstall <engine>`: stop its worker, and delete its virtualenv and its record. § 10. */
const command: CommandModule<UninstallOptions> = {
    description: 'Remove an engine the server installed: stops its worker and deletes its virtualenv, and leaves its weights',
    args: [{ name: 'engine', description: 'An installed engine id, such as kokoro', required: true }],
    options: [
        { flags: '--server <url>', description: 'The server to ask. Default: 127.0.0.1 on the configured port', envVar: 'RHAPSODE_SERVER' },
        { flags: '--token <token>', description: 'management.token, for a server on another machine', envVar: 'RHAPSODE_MANAGEMENT_TOKEN' },
        { flags: '-y, --yes', description: 'Uninstall without asking', type: 'boolean' },
    ],
    run: async (opts, ctx, args) => {
        let client: Client;
        try {
            client = await import('../lib/management.client.js');
        } catch {
            ctx.logger.error('the packages are not built. Run `pnpm build`, start the server, and try again.');
            return 1;
        }

        const [engine] = args as [string];
        const api = await serverApi(ctx, opts, client);
        if (ctx.isInteractive()) {
            return wizard(ctx, { title: `rhapsode uninstall ${engine}` }, async w =>
                uninstall(api, client, interactiveUi(w, opts.yes === true), engine),
            );
        }
        return uninstall(api, client, plainUi(ctx, opts.yes === true), engine);
    },
};

export default command;
