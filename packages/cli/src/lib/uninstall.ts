import { reportFailure, type Ui } from './job.ui.js';
import type { ManagementClient } from './management.client.js';

type Client = typeof import('./management.client.js');

/**
 * Uninstall one engine, once somebody has said yes.
 *
 * A script is asked too, unlike a reinstall, and only `--yes` answers for it: a reinstall leaves an
 * engine behind when it goes wrong, and this one leaves nothing but the weights when it goes right.
 * Which engines may go is the server's to say, so its refusals are passed on as it worded them.
 */
export async function uninstall(api: ManagementClient, client: Client, ui: Ui, engine: string): Promise<number> {
    try {
        const question =
            `Uninstall ${engine}? Its worker is stopped and its virtualenv deleted. ` + 'Downloaded weights stay where the engine put them.';
        if (!(await ui.confirm(question, false))) {
            ui.warn('Not uninstalled. `--yes` uninstalls without asking.');
            return 1;
        }
        await api.uninstall(engine);
        ui.success(`${engine} was uninstalled. Its downloaded weights are still on the server's machine.`);
        return 0;
    } catch (error) {
        reportFailure(error, client, ui);
        return 1;
    }
}
