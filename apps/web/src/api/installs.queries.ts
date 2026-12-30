import { queryOptions, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { InstallJob, ReinstallOutdated } from '@maroonedsoftware/rhapsode-sdk';

import { sdk } from './client';
import { queryKeys } from './query.keys';
import { unwrap } from './sdk.error';

export const installJobsOptions = queryOptions({
    queryKey: queryKeys.installs.list(),
    queryFn: async () => unwrap<InstallJob[]>(await sdk.public.installJobs()),
});

export function useInstallJobs() {
    return useQuery(installJobsOptions);
}

/** One job, shared by the panel that shows it and the feed that reads it again when its stream dies. */
export const installJobOptions = (id: string) =>
    queryOptions({
        queryKey: queryKeys.installs.detail(id),
        queryFn: async () => unwrap<InstallJob>(await sdk.public.installJob(id)),
    });

export function useInstallJob(id: string | undefined) {
    return useQuery({ ...installJobOptions(id ?? ''), enabled: id !== undefined });
}

/**
 * What changes when a job starts or ends: the catalog's `installed` and `outdated`, the engine list
 * a reinstall gives a new `workerVersion`, and the job list.
 *
 * Invalidated rather than patched. The core is the one writer of all three, and a guess at what it
 * now says is the answer the page would have to take back when the refetch lands.
 */
export function invalidateAfterJob(queryClient: QueryClient): Promise<void> {
    return Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.engines() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.installs.all() }),
    ]).then(() => undefined);
}

export function useInstallEngine() {
    const queryClient = useQueryClient();
    return useMutation({
        // `pull` names the variant the same job downloads once the engine is registered, and
        // `accept` the weights licence the person was shown and said yes to. § 10.
        mutationFn: async ({ engine, pull, accept }: { engine: string; pull?: string; accept: string }) =>
            unwrap<InstallJob>(await sdk.public.installEngine(engine, { ...(pull === undefined ? {} : { pull }), accept })),
        onSettled: () => invalidateAfterJob(queryClient),
    });
}

export function usePullEngine() {
    const queryClient = useQueryClient();
    return useMutation({
        mutationFn: async ({ engine, variant }: { engine: string; variant?: string }) =>
            unwrap<InstallJob>(await sdk.public.pullEngine(engine, variant === undefined ? {} : { variant })),
        onSettled: () => invalidateAfterJob(queryClient),
    });
}

/**
 * Load a variant that compiles and unload it, so its first request does not compile. It takes a slot
 * on the card and may evict an idle model, which is why the page asks first. § 10.
 */
export function useWarmEngine() {
    const queryClient = useQueryClient();
    return useMutation({
        mutationFn: async ({ engine, variant }: { engine: string; variant: string }) =>
            unwrap<InstallJob>(await sdk.public.warmEngine(engine, { variant })),
        onSettled: () => invalidateAfterJob(queryClient),
    });
}

export function useUninstallEngine() {
    const queryClient = useQueryClient();
    return useMutation({
        mutationFn: async (engine: string) => {
            unwrap(await sdk.public.uninstallEngine(engine));
        },
        onSettled: () => invalidateAfterJob(queryClient),
    });
}

/**
 * Rebuild an installed engine beside itself and swap it in. `accept` is the weights licence, sent only
 * once the core has asked for it and the dialog has shown it: the core knows what was accepted before
 * and the page does not, so sending it every time accepted new terms nobody had seen. § 10.
 */
export function useReinstallEngine() {
    const queryClient = useQueryClient();
    return useMutation({
        mutationFn: async ({ engine, accept }: { engine: string; accept?: string }) =>
            unwrap<InstallJob>(await sdk.public.reinstallEngine(engine, accept === undefined ? {} : { accept })),
        onSettled: () => invalidateAfterJob(queryClient),
    });
}

/** A reinstall for every outdated engine this server installed. The core decides which. § 10. */
export function useReinstallOutdated() {
    const queryClient = useQueryClient();
    return useMutation({
        mutationFn: async () => unwrap<ReinstallOutdated>(await sdk.public.reinstallOutdated()),
        onSettled: () => invalidateAfterJob(queryClient),
    });
}
