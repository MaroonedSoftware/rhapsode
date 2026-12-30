import { IsHttpError } from '@maroonedsoftware/errors';
import { DispatchError } from '@rhapsode/contract';

/** Every code in the taxonomy, with the status and the retryability each one carries. § 6. */
export const TAXONOMY = {
    bad_request: { status: 400, retryable: false },
    unknown_engine: { status: 404, retryable: false },
    unknown_voice: { status: 404, retryable: false },
    unsupported: { status: 422, retryable: false },
    model_unavailable: { status: 503, retryable: true },
    oom: { status: 503, retryable: true },
    overloaded: { status: 429, retryable: true },
    internal: { status: 500, retryable: false },
    forbidden: { status: 403, retryable: false },
    conflict: { status: 409, retryable: false },
} as const;

export type ErrorCode = keyof typeof TAXONOMY;

/**
 * A failure the core can put on the wire as the protocol's envelope.
 *
 * `retryable` comes from the code rather than from the caller, so the two cannot disagree. The
 * distinction it draws is between "this request was wrong" and "this request was fine and the
 * server was not", and a caller that conflates them either retries a permanent failure forever or
 * discards work that would have succeeded on the next pass.
 */
export class RhapsodeError extends Error {
    readonly status: number;
    readonly retryable: boolean;
    /** The weights licence an install or a reinstall has to accept, on the refusals about one. § 10. */
    readonly acceptLicense?: string;

    constructor(
        readonly code: ErrorCode,
        message: string,
        options?: { cause?: unknown; acceptLicense?: string },
    ) {
        super(message, options);
        this.name = 'RhapsodeError';
        this.status = TAXONOMY[code].status;
        this.retryable = TAXONOMY[code].retryable;
        if (options?.acceptLicense !== undefined) this.acceptLicense = options.acceptLicense;
    }

    envelope(): { error: { code: ErrorCode; message: string; retryable: boolean; acceptLicense?: string } } {
        return {
            error: {
                code: this.code,
                message: this.message,
                retryable: this.retryable,
                ...(this.acceptLicense === undefined ? {} : { acceptLicense: this.acceptLicense }),
            },
        };
    }

    static unknownEngine(id: string, known: string[]): RhapsodeError {
        return new RhapsodeError(
            'unknown_engine',
            `no engine "${id}"; this server has ${known.length > 0 ? known.sort().join(', ') : 'none installed'}`,
        );
    }
}

/**
 * Whatever went wrong, as an envelope.
 *
 * A worker's own envelope is passed through unchanged where one arrived, because the worker knows
 * more about its failure than the core does. An error code the core has never heard of keeps its
 * message and its retryable flag and loses only the code: those two are what decide what the caller
 * does next, and losing them because a newer worker used a newer code is the worst possible trade.
 */
export function asRhapsodeError(error: unknown): RhapsodeError {
    if (error instanceof RhapsodeError) return error;

    if (error instanceof DispatchError) {
        return new RhapsodeError(error.code, error.message, { cause: error });
    }

    if (IsHttpError(error)) {
        // ServerKit's own refusals: a policy's 403, the body gate's 400, 411 and 415. Before this
        // branch every one of them went out as an `internal` 500, which told a client whose request
        // was wrong that the server had broken. A policy puts its client-facing reason in `details`.
        const detail = (error.details as { message?: unknown } | undefined)?.message;
        const message = typeof detail === 'string' ? detail : error.message;
        return new RhapsodeError(codeForStatus(error.statusCode), message, { cause: error });
    }

    return new RhapsodeError('internal', error instanceof Error ? error.message : String(error), { cause: error });
}

/** Read a worker's error envelope, tolerating a code from a contract we have not met. § 9. */
export function fromWorkerEnvelope(body: unknown, fallbackStatus: number): RhapsodeError {
    const envelope = (body as { error?: { code?: unknown; message?: unknown; retryable?: unknown } } | null)?.error;
    const message = typeof envelope?.message === 'string' ? envelope.message : 'the worker failed and said nothing useful';
    const code = typeof envelope?.code === 'string' && envelope.code in TAXONOMY ? (envelope.code as ErrorCode) : undefined;

    if (code !== undefined) return new RhapsodeError(code, message);

    // An unfamiliar code, or none at all. Keep what the worker said and derive the rest from the
    // status it used, which is the one signal that cannot be unfamiliar.
    const derived = (Object.entries(TAXONOMY) as [ErrorCode, { status: number }][]).find(([, entry]) => entry.status === fallbackStatus);
    return new RhapsodeError(derived?.[0] ?? 'internal', message);
}

/**
 * The code for a status that arrived without one. 401 is `forbidden` because the only thing here
 * that authenticates is the management guard, and to a client the two mean the same: not you.
 */
function codeForStatus(status: number): ErrorCode {
    if (status === 401 || status === 403) return 'forbidden';
    if (status === 409) return 'conflict';
    if (status === 429) return 'overloaded';
    if (status >= 500) return 'internal';
    return 'bad_request';
}
