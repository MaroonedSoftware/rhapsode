import { SettingsPatch } from '@rhapsode/contract';

import type { RhapsodeConfig } from '../config.js';

/**
 * What a setting may be, wherever it was written. protocol.md § 10, "Settings".
 *
 * One set of rules for `PATCH /settings` and for the operator's file. The file used to be cast to its
 * type and believed, and `"origins": "http://tower:8081"`, a string where a list belongs, turned the
 * check that keeps foreign pages out of the install routes into a substring search.
 */

/** What is wrong with a body or a file as a settings patch, each reason naming its setting. */
export const reasonsFrom = (issues: readonly { code?: string; path: PropertyKey[]; message: string }[], whole: string): string[] =>
    issues.map(issue => {
        const key = issue.path.map(String).join('.') || whole;
        // The contract states the floor as a pattern, which reads to a person as line noise.
        return `${key}: ${key === 'management.token' && issue.code === 'invalid_format' ? WEAK_TOKEN : issue.message}`;
    });

const WEAK_TOKEN = 'shorter than 16 characters, and it lets a caller in from anywhere; `openssl rand -base64 32` makes a good one';

/**
 * Whether a token already in the state database is one `PATCH /settings` would refuse today, because it
 * was written before there was a floor.
 */
export const isWeakToken = (token: unknown): boolean => token !== undefined && !SettingsPatch.safeParse({ management: { token } }).success;

/** The first entry of `management.origins` that no browser would send, described; `undefined` when all are fine. */
export function wrongOrigin(origins: readonly string[] | null | undefined): string | undefined {
    const wrong = origins?.find(origin => !isOrigin(origin));
    if (wrong === undefined) return undefined;
    return `"${wrong}" in management.origins is not an origin: that is a scheme, a host and a port, such as http://tower:8081, with nothing after them`;
}

/** `http://tower:8081`, exactly: what a browser sends as `Origin`, and nothing a browser never would. */
function isOrigin(text: string): boolean {
    try {
        const url = new URL(text);
        return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === text;
    } catch {
        return false;
    }
}

/** The spellings `keepAliveSeconds` replaced, which a file may still have and a patch never could. § 3. */
const DEPRECATED = ['idleUnloadSeconds', 'idleTerminateSeconds'] as const;

/**
 * The operator's file, checked and with its values as the core reads them, or an error naming every
 * key that is wrong.
 *
 * Three things a file may hold that a patch may not: a group that is `null`, the deprecated
 * keep-alives, and the rest of an engine's entry, which is not a setting. A `null` is "not set", as
 * the documented sample writes it, and is dropped here so that nothing after this has to know.
 */
export function checkedConfig(file: Record<string, unknown>, path: string): RhapsodeConfig {
    const groups = withoutNulls(file);
    const residency = isObject(groups.residency) ? { ...groups.residency } : groups.residency;
    const deprecated: Record<string, number> = {};
    const reasons: string[] = [];

    if (isObject(residency)) {
        for (const key of DEPRECATED) {
            const value = residency[key];
            delete residency[key];
            if (value === undefined || value === null) continue;
            // The rule their replacement has, by asking about the replacement.
            const parsed = SettingsPatch.safeParse({ residency: { keepAliveSeconds: value } });
            if (parsed.success) deprecated[key] = parsed.data.residency!.keepAliveSeconds!;
            else reasons.push(...reasonsFrom(parsed.error.issues, '').map(reason => reason.replace('keepAliveSeconds', key)));
        }
    }

    const engines = isObject(groups.engines) ? groups.engines : undefined;
    const parsed = SettingsPatch.safeParse({
        ...groups,
        ...(residency === undefined ? {} : { residency }),
        ...(engines === undefined
            ? {}
            : {
                  engines: Object.fromEntries(
                      Object.entries(engines).map(([id, entry]) => [id, isObject(entry) ? { keepAliveSeconds: entry.keepAliveSeconds } : entry]),
                  ),
              }),
    });

    if (!parsed.success) reasons.push(...reasonsFrom(parsed.error.issues, 'the file'));
    const origin = parsed.success ? wrongOrigin(parsed.data.management?.origins) : undefined;
    if (origin !== undefined) reasons.push(origin);
    if (!parsed.success || reasons.length > 0) {
        throw new Error(`${path} has settings this server cannot use, so it has not started. ${reasons.join('; ')}`);
    }

    const checked: Record<string, unknown> = {};
    for (const [group, members] of Object.entries(parsed.data)) {
        if (group !== 'engines' && members !== undefined) checked[group] = withoutNulls(members);
    }
    if (Object.keys(deprecated).length > 0) checked.residency = { ...(checked.residency as object), ...deprecated };
    if (engines !== undefined) {
        checked.engines = Object.fromEntries(
            Object.entries(engines).map(([id, entry]) => {
                const { keepAliveSeconds: _written, ...rest } = entry as Record<string, unknown>;
                const seconds = parsed.data.engines?.[id]?.keepAliveSeconds;
                return [id, seconds === undefined || seconds === null ? rest : { ...rest, keepAliveSeconds: seconds }];
            }),
        );
    }
    return checked as RhapsodeConfig;
}

const withoutNulls = (value: object): Record<string, unknown> =>
    Object.fromEntries(Object.entries(value).filter(([, member]) => member !== null && member !== undefined));

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
