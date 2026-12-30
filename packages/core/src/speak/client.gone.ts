import type { FastifyReply } from 'fastify';

/**
 * A signal that fires if the connection closes before the answer has been written. § 6.
 *
 * It listens to the response and not the request. Node emits `close` on an IncomingMessage once its
 * body has been read, which for a POST is before its handler runs, so a listener on the request is
 * attached to an event that has already happened: measured on Node 22.23 and 26.7, one added after the
 * body was read never fired. The core had exactly that listener, and a client that hung up while its
 * request was queued, loading or buffering was never noticed. The response closes with the connection.
 *
 * Call it before the first `await`. A response already closed is still seen, but only as closed.
 */
export function clientGone(reply: FastifyReply): AbortSignal {
    const raw = reply.raw;
    const controller = new AbortController();
    const closed = () => {
        // A response also closes when it has been answered in full, and nobody has gone then.
        if (!raw.writableFinished) controller.abort();
    };
    if (raw.destroyed) closed();
    else raw.once('close', closed);
    return controller.signal;
}
