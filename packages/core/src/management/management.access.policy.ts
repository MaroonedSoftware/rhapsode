import { isIP } from 'node:net';

import { type AuthenticationSession, invalidAuthenticationSession } from '@maroonedsoftware/authentication';
import { BasePolicyService, Policy, type PolicyContext, type PolicyEnvelope, type PolicyResult } from '@maroonedsoftware/policies';
import { DateTime } from 'luxon';

/** The one policy this core has. protocol.md § 10. */
export const MANAGEMENT_ACCESS_POLICY = 'management.access';

export interface ManagementAccessContext extends PolicyContext {
    /** The socket's peer address, as Fastify reports it. */
    ip: string;
    /** `X-Forwarded-For`, when a proxy in front of the core set it. */
    forwardedFor?: string;
    /** The `Origin` a browser attached, absent from curl, the wizard, and a same-origin GET. */
    origin?: string;
    /** The `Host` the request was addressed to, absent only from an HTTP/1.0 client, which no browser is. */
    host?: string;
    /** `X-Forwarded-Host`, when a proxy in front of the core set it: the `Host` the proxy was asked for. */
    forwardedHost?: string;
    session: AuthenticationSession;
}

/**
 * Which web pages this core answers: this machine's own, and the origins the operator named in
 * `management.origins`. protocol.md § 10, and § 12, which applies it to `/mcp`.
 *
 * One rule rather than one per route, because the reason is the same wherever it is applied: any
 * page the operator visits can make their browser send a request, and `Origin` is the only thing
 * that says whose page it was. A second list for a second route would be an operator adding their
 * page to one of them and finding it refused by the other.
 */
export class OriginRule {
    constructor(private readonly allowedOrigins: readonly string[] = []) {}

    /** An absent `Origin` is curl, the wizard or an agent, not a page, and is left to the route to judge. */
    admits(origin: string | undefined): boolean {
        return origin === undefined || isLoopbackOrigin(origin) || this.allowedOrigins.includes(origin);
    }

    /**
     * Whether a page loaded from this `Host` can only be one this box served: a name for this machine,
     * an address, or the host of an origin the operator named.
     *
     * An address is admitted whoever's it is, because rebinding works by changing what a name
     * resolves to, and an address resolves to nothing else. Refusing them would refuse every page and
     * script that reaches the box as `http://192.168.1.5:8081` and stop no attack. The port is not
     * compared, for the same reason: what is being recognised is the name.
     */
    admitsHost(host: string | undefined): boolean {
        if (host === undefined) return true;
        const name = hostnameOf(host);
        if (name === undefined) return false;
        return (
            name === 'localhost' || isIP(name) !== 0 || this.allowedOrigins.some(origin => hostnameOf(origin.replace(/^https?:\/\//, '')) === name)
        );
    }
}

/** The name in a `Host` header, as the URL parser spells it, or `undefined` for one that is not a host. */
function hostnameOf(host: string): string | undefined {
    // Anything that would end the host or begin a userinfo: `evil.example@127.0.0.1` is not 127.0.0.1.
    if (/[\s@/?#\\]/.test(host)) return undefined;
    try {
        return new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, '');
    } catch {
        return undefined;
    }
}

/**
 * A local caller, or one holding the management token, and never a web page that did not come from
 * this machine or from an origin the operator named.
 *
 * The server has no other authentication and binds every interface by default, and these routes
 * run pip. A management route open to the LAN is remote code execution for anyone on it, and the
 * default has to be safe for the operator who never reads this.
 *
 * Loopback alone was not enough, and was measured not to be: any web page the operator visits can
 * make their browser POST to localhost, and the browser is a loopback caller. A cross-site
 * `POST /engines/tone/install` from `Origin: https://evil.example` answered 202 and installed. A
 * browser always names the page's origin on a cross-site request and on every POST, and a page
 * cannot forge it, so refusing a foreign `Origin` closes that, and closes a rebound page's writes.
 *
 * It does not close a rebound page's reads. A same-origin `GET` carries no `Origin`, and to the
 * browser a page on `http://evil.example:8080` whose name now resolves to 127.0.0.1 is same-origin
 * with this server. That page could read `/settings` and every job, and through the image's page port
 * it did so with the token nginx attaches. The one thing such a request cannot hide is the name it
 * was sent to, so `Host` is checked as well.
 */
export class ManagementAccessPolicy extends Policy<ManagementAccessContext> {
    constructor(private readonly origins: OriginRule = new OriginRule()) {
        super();
    }

    async evaluate(context: ManagementAccessContext): Promise<PolicyResult> {
        if (!this.origins.admits(context.origin)) {
            const reason = `management routes do not answer pages from ${context.origin}; add it to management.origins if it is yours`;
            return this.deny(reason, { message: reason }, { ip: context.ip, origin: context.origin });
        }
        const authenticated = context.session !== invalidAuthenticationSession;
        if (!authenticated && !isLocalCaller(context.ip, context.forwardedFor)) {
            const reason = 'management routes answer loopback callers, or a caller presenting management.token as a bearer token';
            return this.deny(reason, { message: reason }, { ip: context.ip, forwardedFor: context.forwardedFor });
        }

        // A page cannot know the token, so a caller that presents it itself is no rebound page and may
        // use any name for this box. Behind a proxy the token may be the proxy's own, as nginx's is.
        if (authenticated && context.forwardedHost === undefined) return this.allow();

        // Both, because only a proxy's word is in the second, and a page talking to the core directly
        // can write that header itself. A chain of proxies lists one host each.
        const foreign = [context.host, ...(context.forwardedHost?.split(',').map(host => host.trim()) ?? [])].find(
            host => !this.origins.admitsHost(host),
        );
        if (foreign !== undefined) {
            const reason = `management routes do not answer to the name ${foreign}; add http://${foreign} to management.origins if it is yours, or use an address`;
            return this.deny(reason, { message: reason }, { ip: context.ip, host: context.host, forwardedHost: context.forwardedHost });
        }
        return this.allow();
    }
}

/**
 * On this machine, including through a proxy that is also on this machine but only when the client
 * it forwarded for is too.
 *
 * A proxy in front of the core (the web app's dev server, or nginx) connects from loopback, so
 * without this every caller it forwarded would be local, and a web app served to the LAN would hand
 * the LAN the install routes. `X-Forwarded-For` is believed only from a loopback peer, and it can
 * only make a caller less trusted, never more: omitting it gains a local caller nothing it lacked.
 */
export function isLocalCaller(ip: string, forwardedFor?: string): boolean {
    if (!isLoopback(ip)) return false;
    if (forwardedFor === undefined || forwardedFor.trim() === '') return true;
    return forwardedFor.split(',').every(hop => isLoopback(hop.trim()));
}

/** `http://localhost:8081`, `http://127.0.0.1:3000`, `http://[::1]`: a page served from this machine. */
export function isLoopbackOrigin(origin: string): boolean {
    let url: URL;
    try {
        url = new URL(origin);
    } catch {
        // Includes the literal `null` a sandboxed frame or a file:// page sends, which is nobody's.
        return false;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || isLoopback(host);
}

/**
 * 127.0.0.0/8 and ::1, including IPv4 loopback as an IPv6 socket reports it.
 *
 * The mapped form matters because the server binds `::` by default, and on a dual-stack socket a
 * connection to 127.0.0.1 arrives as `::ffff:127.0.0.1`. Checking only `127.` would refuse the
 * operator on their own machine.
 */
export function isLoopback(ip: string): boolean {
    const address = ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : ip;
    return address === '::1' || /^127(\.\d{1,3}){3}$/.test(address);
}

type RhapsodePolicies = { [MANAGEMENT_ACCESS_POLICY]: ManagementAccessContext };

export class RhapsodePolicyService extends BasePolicyService<RhapsodePolicies> {
    protected async buildEnvelope(): Promise<PolicyEnvelope> {
        return { now: DateTime.utc() };
    }
}
