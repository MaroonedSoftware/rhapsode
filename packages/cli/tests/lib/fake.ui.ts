import type { Ui } from '../../src/lib/job.ui.js';

/** A terminal that keeps what it was told, and gives every question one answer. */
export function fakeUi(answer: boolean): { ui: Ui; said: string[]; asked: string[] } {
    const said: string[] = [];
    const asked: string[] = [];
    const say = (message: string) => void said.push(message);
    return {
        said,
        asked,
        ui: {
            info: say,
            warn: say,
            error: say,
            success: say,
            confirm: async message => {
                asked.push(message);
                return answer;
            },
            progress: () => ({ step: () => {}, line: () => {}, stop: () => {} }),
        },
    };
}
