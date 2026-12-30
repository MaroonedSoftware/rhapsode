import { useEffect, useRef, useState } from 'react';
import { Alert, Anchor, Button, Card, Grid, Group, SimpleGrid, Stack, Text, Title } from '@mantine/core';
import { IconDownload, IconPackage, IconRefresh, IconTrash } from '@tabler/icons-react';
import type { CatalogEntry, InstallJob } from '@maroonedsoftware/rhapsode-sdk';

import { useCatalog } from '../../api/catalog.queries';
import { useEngines } from '../../api/engines.queries';
import {
    useInstallEngine,
    useInstallJobs,
    usePullEngine,
    useReinstallEngine,
    useReinstallOutdated,
    useUninstallEngine,
    useWarmEngine,
} from '../../api/installs.queries';
import { apiErrorCode, licenseToAccept } from '../../api/sdk.error';
import { InstallModal } from '../installs/install.modal';
import { JobPanel } from '../installs/job.panel';
import { JobsList } from '../installs/jobs.list';
import { WARM_COST, WarmOffer } from '../installs/warm.offer';
import { ConfirmModal } from '../shared/confirm.modal';
import { EmptyState } from '../shared/empty.state';
import { ErrorAlert } from '../shared/error.alert';
import { notifyFailure, notifyInfo, notifySuccess } from '../shared/notify';
import { PageHeader } from '../shared/page.header';
import { PageSkeleton } from '../shared/page.skeleton';
import { severityColor } from '../shared/status';
import { EngineCard } from './engine.card';
import { LicenseLine } from './license.line';
import { LoadedModels } from './loaded.models';

/** Every engine that exists, with both licences, which of them this box has, and the means to change that. */
export function CatalogPage() {
    const catalog = useCatalog();
    const jobs = useInstallJobs();
    const install = useInstallEngine();
    const pull = usePullEngine();
    const uninstall = useUninstallEngine();
    const reinstall = useReinstallEngine();
    const reinstallAll = useReinstallOutdated();
    const warm = useWarmEngine();
    const engines = useEngines();

    const [installing, setInstalling] = useState<CatalogEntry | undefined>(undefined);
    const [removing, setRemoving] = useState<CatalogEntry | undefined>(undefined);
    const [rebuilding, setRebuilding] = useState<CatalogEntry | undefined>(undefined);
    const [watching, setWatching] = useState<string | undefined>(undefined);
    // A job this page just started, or asked to see. The jobs sit below every card and "On the card",
    // so a click on the first card started something that happened off screen; this brings it into
    // view and moves focus to it once its panel exists. Choosing from the job list does not.
    const [rebuildingAll, setRebuildingAll] = useState(false);
    const [following, setFollowing] = useState<string | undefined>(undefined);
    const jobRegion = useRef<HTMLDivElement>(null);
    const watch = (id: string) => {
        setWatching(id);
        setFollowing(id);
    };
    const [warming, setWarming] = useState<{ entry: CatalogEntry; variant: string } | undefined>(undefined);
    // A worker already running answers its capability document without anything being started.
    const running = (engine: string) => engines.data?.find(summary => summary.id === engine)?.process === 'up';
    const askToWarm = (engine: string, variant: string) => {
        const entry = catalog.data?.find(candidate => candidate.id === engine);
        if (entry === undefined) return;
        warm.reset();
        setWarming({ entry, variant });
    };

    // The job list is a management route and the catalog is not, so a page opened from another
    // machine can read the catalog and be refused this. That refusal is the whole answer to "why
    // are there no buttons", so it is said once, here, rather than on every button.
    const managed = !(jobs.isError && apiErrorCode(jobs.error) === 'forbidden');
    const pending = (engine: string): InstallJob | undefined =>
        jobs.data?.find(job => job.engine === engine && (job.state === 'queued' || job.state === 'running'));
    // A restarted core has forgotten every job, so the newest is remembered here: without it the panel
    // that should say what became of an install went with the list the moment it was refetched.
    const newest = jobs.data?.[0]?.id;
    const [lastNewest, setLastNewest] = useState(newest);
    if (newest !== undefined && newest !== lastNewest) setLastNewest(newest);
    const shown = watching ?? newest ?? lastNewest;

    useEffect(() => {
        if (following === undefined || following !== shown || jobRegion.current === null) return;
        jobRegion.current.scrollIntoView?.({ block: 'start' });
        jobRegion.current.focus({ preventScroll: true });
        setFollowing(undefined);
    }, [following, shown, jobs.data]);
    // The core decides what is behind; the page only counts what it was told, and only what it may rebuild.
    const behind = (catalog.data ?? []).filter(entry => entry.managed && entry.outdated === true && pending(entry.id) === undefined);

    // What the core wants agreed to before it reinstalls, once it has said so, and still shown while
    // the request that agrees to it is on its way.
    const relicensed = licenseToAccept(reinstall.error) ?? (reinstall.isPending ? reinstall.variables.accept : undefined);
    // Read from the catalog as it is now, which a refusal refetches: the licence a dialog shows and
    // then accepts must be the core's, and not one from before an upgrade.
    const current = (entry: CatalogEntry | undefined) => catalog.data?.find(candidate => candidate.id === entry?.id) ?? entry;
    const installEntry = installing && current(installing);
    const rebuildEntry = rebuilding && current(rebuilding);

    const confirmInstall = (pull: string | undefined) => {
        if (installEntry === undefined) return;
        install.mutate(
            // Sent for every engine, not only those whose weights need it: the core checks it either
            // way, and it is the licence the modal put in front of the person who pressed install.
            { engine: installEntry.id, ...(pull === undefined ? {} : { pull }), accept: installEntry.license.weights },
            {
                onSuccess: job => {
                    setInstalling(undefined);
                    watch(job.id);
                },
            },
        );
    };

    const startPull = (entry: CatalogEntry) =>
        pull.mutate(
            { engine: entry.id, ...(entry.defaultVariant === undefined ? {} : { variant: entry.defaultVariant }) },
            {
                onSuccess: job => watch(job.id),
                onError: error => notifyFailure(`Downloading ${entry.displayName} did not start`, error, 'The server did not answer.'),
            },
        );

    const confirmRemove = () => {
        if (removing === undefined) return;
        const name = removing.displayName;
        uninstall.mutate(removing.id, {
            onSuccess: () => {
                setRemoving(undefined);
                notifySuccess(`${name} was uninstalled. Its downloaded weights are still on this machine.`);
            },
        });
    };

    const confirmReinstall = () => {
        if (rebuilding === undefined) return;
        // The first press sends no licence. If the core refuses for want of one, the dialog shows it and
        // the next press is somebody agreeing to it. § 10.
        reinstall.mutate(
            { engine: rebuilding.id, ...(relicensed === undefined ? {} : { accept: relicensed }) },
            {
                onSuccess: job => {
                    setRebuilding(undefined);
                    watch(job.id);
                },
            },
        );
    };

    const confirmWarm = () => {
        if (warming === undefined) return;
        warm.mutate(
            { engine: warming.entry.id, variant: warming.variant },
            {
                onSuccess: job => {
                    setWarming(undefined);
                    watch(job.id);
                },
            },
        );
    };

    const startReinstallAll = () =>
        reinstallAll.mutate(undefined, {
            onSuccess: ({ jobs: started, skipped }) => {
                setRebuildingAll(false);
                if (started[0] !== undefined) watch(started[0].id);
                const licence = skipped.filter(entry => entry.reason === 'licence').map(entry => entry.engine);
                if (licence.length > 0) {
                    notifyInfo(
                        'Some engines were left alone',
                        `${licence.join(', ')}: the weights licence has to be accepted again, so reinstall ${licence.length === 1 ? 'it' : 'each one'} from its card.`,
                    );
                }
            },
        });

    const actions = (entry: CatalogEntry) => {
        if (!managed) return undefined;
        const busy = pending(entry.id);
        if (busy !== undefined) {
            return (
                <Button variant="light" size="xs" onClick={() => watch(busy.id)}>
                    Show progress
                </Button>
            );
        }
        if (entry.installed === 'no') {
            return (
                <Button
                    size="xs"
                    leftSection={<IconPackage size={14} />}
                    onClick={() => {
                        install.reset();
                        setInstalling(entry);
                    }}
                >
                    Install
                </Button>
            );
        }
        return (
            <>
                {/* Only what this page installed and an upgrade left behind. A hand-configured engine is the operator's to rebuild. */}
                {entry.managed && entry.outdated === true ? (
                    <Button
                        size="xs"
                        leftSection={<IconRefresh size={14} />}
                        onClick={() => {
                            reinstall.reset();
                            setRebuilding(entry);
                        }}
                    >
                        Reinstall
                    </Button>
                ) : undefined}
                <WarmOffer entry={entry} ask={running(entry.id)} onWarm={variant => askToWarm(entry.id, variant)} />
                {entry.defaultVariant === undefined ? undefined : (
                    <Button
                        variant="light"
                        size="xs"
                        leftSection={<IconDownload size={14} />}
                        loading={pull.isPending && pull.variables?.engine === entry.id}
                        onClick={() => startPull(entry)}
                    >
                        Download {entry.defaultVariant} weights
                    </Button>
                )}
                {/* Only what this page installed. An engine configured by hand is the operator's to remove. */}
                {entry.managed ? (
                    <Button
                        variant="subtle"
                        color="red"
                        size="xs"
                        leftSection={<IconTrash size={14} />}
                        onClick={() => {
                            uninstall.reset();
                            setRemoving(entry);
                        }}
                    >
                        Uninstall
                    </Button>
                ) : undefined}
            </>
        );
    };

    return (
        <Stack gap="lg">
            <PageHeader
                title="Engines"
                description="Every engine rhapsode knows about, with the licence for its code and, separately, for its weights."
            />
            {managed ? undefined : <ErrorAlert tone="info" title="Installing is only for the machine running rhapsode" error={jobs.error} />}
            {managed && behind.length > 0 ? (
                <Alert
                    color={severityColor.warning}
                    title={`${behind.length === 1 ? 'One engine was' : `${behind.length} engines were`} installed by an earlier release`}
                >
                    <Group justify="space-between" align="center" gap="sm">
                        <Text size="sm" maw={640}>
                            {behind.map(entry => entry.displayName).join(', ')} still {behind.length === 1 ? 'works' : 'work'}, but never{' '}
                            {behind.length === 1 ? 'sends' : 'send'} anything added to rhapsode since. Reinstalling builds each a new virtualenv
                            beside its old one, so nothing stops working while it runs.
                        </Text>
                        <Button
                            size="xs"
                            leftSection={<IconRefresh size={14} />}
                            onClick={() => {
                                reinstallAll.reset();
                                setRebuildingAll(true);
                            }}
                        >
                            Reinstall all
                        </Button>
                    </Group>
                </Alert>
            ) : undefined}
            {catalog.isPending ? (
                <PageSkeleton variant="card" />
            ) : catalog.isError ? (
                <ErrorAlert title="The catalog did not load" error={catalog.error} fallback="The rhapsode server did not answer." />
            ) : catalog.data.length === 0 ? (
                <EmptyState
                    title="No engines"
                    action={
                        <Anchor href="https://rhapsode.dev/docs/engines" target="_blank" rel="noreferrer" size="sm">
                            The engines rhapsode can run
                        </Anchor>
                    }
                >
                    This rhapsode knows about no engines, which means its catalog is empty.
                </EmptyState>
            ) : (
                <SimpleGrid cols={{ base: 1, md: 2 }}>
                    {catalog.data.map(entry => (
                        <EngineCard key={entry.id} entry={entry} actions={actions(entry)} />
                    ))}
                </SimpleGrid>
            )}

            <LoadedModels />

            {managed && jobs.data !== undefined && shown !== undefined ? (
                <Stack gap="sm">
                    <Title order={2} size="h3">
                        Jobs
                    </Title>
                    <Grid>
                        <Grid.Col span={{ base: 12, md: 4 }}>
                            <Card padding="xs">
                                <JobsList jobs={jobs.data} selected={shown} onSelect={setWatching} />
                            </Card>
                        </Grid.Col>
                        <Grid.Col span={{ base: 12, md: 8 }} ref={jobRegion} tabIndex={-1} aria-label="The job shown">
                            <JobPanel key={shown} jobId={shown} onWarm={askToWarm} />
                        </Grid.Col>
                    </Grid>
                </Stack>
            ) : undefined}

            <InstallModal
                // Keyed, so the next engine's dialog starts with the download ticked again.
                key={installing?.id}
                entry={installEntry}
                onClose={() => setInstalling(undefined)}
                onConfirm={confirmInstall}
                installing={install.isPending}
                error={install.error ?? undefined}
            />
            <ConfirmModal
                opened={removing !== undefined}
                onClose={() => setRemoving(undefined)}
                onConfirm={confirmRemove}
                title={removing ? `Uninstall ${removing.displayName}?` : ''}
                confirmLabel="Uninstall"
                confirming={uninstall.isPending}
                error={uninstall.error ?? undefined}
            >
                Its worker is stopped and its virtualenv deleted. Downloaded weights stay where the engine put them, because other tools on this
                machine may share that cache.
            </ConfirmModal>
            <ConfirmModal
                opened={warming !== undefined}
                onClose={() => setWarming(undefined)}
                onConfirm={confirmWarm}
                title={warming ? `Warm ${warming.entry.displayName} ${warming.variant}?` : ''}
                confirmLabel="Warm"
                tone="default"
                confirming={warm.isPending}
                error={warm.error ?? undefined}
            >
                {`${warming?.entry.displayName ?? ''} ${warming?.variant ?? ''} compiles on its first load, and nothing has warmed it here, so its first request would wait for that. ${WARM_COST}`}
            </ConfirmModal>
            <ConfirmModal
                opened={rebuildingAll}
                onClose={() => setRebuildingAll(false)}
                onConfirm={startReinstallAll}
                title={`Reinstall ${behind.length === 1 ? 'one engine' : `${behind.length} engines`}?`}
                confirmLabel="Reinstall all"
                tone="default"
                confirming={reinstallAll.isPending}
                error={reinstallAll.error ?? undefined}
                errorFallback="The server did not answer."
            >
                {/* One click starts a pip install per engine, which is minutes of downloading each, so it is asked
                    like the single reinstall it is several of. */}
                {`${behind.map(entry => entry.displayName).join(', ')}: each gets a new virtualenv built beside its current one, and keeps working until its own is ready. An engine whose weights licence has to be accepted again is left for its card.`}
            </ConfirmModal>
            <ConfirmModal
                opened={rebuilding !== undefined}
                onClose={() => setRebuilding(undefined)}
                onConfirm={confirmReinstall}
                title={rebuilding ? `Reinstall ${rebuilding.displayName}?` : ''}
                confirmLabel={relicensed === undefined ? 'Reinstall' : 'Reinstall under this licence'}
                tone="default"
                confirming={reinstall.isPending}
                // Being asked is not a failure, so it is the question below rather than a red alert.
                error={relicensed === undefined ? (reinstall.error ?? undefined) : undefined}
            >
                <Stack gap="xs">
                    <Text size="sm">
                        The server builds a new virtualenv beside the current one and switches to it once it works, so {rebuilding?.displayName} keeps
                        working until then. Its next request loads the model again, and any package installed into the old virtualenv by hand is not
                        carried over. Its weights stay where they are.
                    </Text>
                    {relicensed === undefined ? undefined : (
                        <Alert color={severityColor.warning} title="The weights licence has to be accepted" role="status">
                            <Stack gap="xs">
                                {/* The refetched catalog can land after the refusal. Until it names the same licence, only the name is known. */}
                                {rebuildEntry?.license.weights === relicensed ? (
                                    <LicenseLine license={rebuildEntry.license} />
                                ) : (
                                    <Text size="sm">
                                        Weights <b>{relicensed}</b>
                                    </Text>
                                )}
                                <Text size="sm">
                                    Nobody has accepted this one for {rebuilding?.displayName} here yet. Reinstalling now accepts it.
                                </Text>
                            </Stack>
                        </Alert>
                    )}
                </Stack>
            </ConfirmModal>
        </Stack>
    );
}
