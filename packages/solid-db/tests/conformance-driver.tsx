/**
 * Solid driver for the shared live-query conformance suite.
 *
 * Each mount runs inside a `createRoot` so `unmount` disposes via the captured
 * dispose fn; the root stays alive between mount and reads so Solid's reactive
 * getters stay current. Solid auto-tracks signals, so controllable inputs use a
 * signal read inside the query fn (no deps array). Collection/config inputs are
 * passed as accessors, per Solid's arity-based input detection.
 *
 * All registered laws must pass; the driver has no whole-test waivers.
 */
import { describe, expect, it } from 'vitest'
import {
  BTreeIndex,
  BasicIndex,
  coalesce,
  count,
  createCollection,
  createLiveQueryCollection,
  createOptimisticAction,
  eq,
  groupKeys,
  gt,
  localOnlyCollectionOptions,
  sum,
} from '@tanstack/db'
import {
  createRenderEffect,
  createRoot,
  createStore,
  createSignal,
  flush,
  onCleanup,
} from 'solid-js'
import {
  mockSyncCollectionOptions,
  mockSyncCollectionOptionsNoInitialState,
} from '../../db/tests/utils'
import { useLiveQuery } from '../src/useLiveQuery'
import { runSuite } from '../../db/tests/conformance/suite'
import { runRowSnapshotHistories } from '../../db/tests/conformance/row-snapshot-oracle'
import { createPublicationLog } from '../../db/tests/conformance/publication-log'
import { expectPublishedRows } from '../../db/tests/conformance/publication-laws-oracle'
import { makeLaggingSource } from '../../db/tests/conformance/lagging-source'
import { makeSyncSource } from '../../db/tests/conformance/sync-source'
import { makeErrorSource as makeSharedErrorSource } from '../../db/tests/conformance/error-source'
import {
  expectResultSurface,
  selectedRowKeys,
} from '../../db/tests/conformance/result-laws'
import { withScopeSetup } from '../../db/tests/conformance/scope-setup'
import type { PooledLiveQueries } from '@tanstack/db'
import type {
  ConformanceResult,
  ControllableHandle,
  DeferredSourceHandle,
  LiveQueryDriver,
  LiveQueryHandle,
  QueryBuild,
  SourceHandle,
} from '../../db/tests/conformance/contract'

let sourceSeq = 0

function writer<T extends { id: string }>(collection: any) {
  return (type: `insert` | `update` | `delete`, value: T) => {
    collection.utils.begin()
    collection.utils.write({ type, value })
    collection.utils.commit()
  }
}

function makeSource<T extends { id: string }>(
  initialData: ReadonlyArray<T>,
  collectionId?: string,
  options?: { rowUpdateMode?: `full` },
): SourceHandle<T> {
  const collection = createCollection(
    mockSyncCollectionOptions<T>({
      id: collectionId ?? `conformance-solid-${sourceSeq++}`,
      getKey: (r) => r.id,
      initialData: [...initialData],
      rowUpdateMode: options?.rowUpdateMode,
    }),
  )
  const write = writer<T>(collection)
  return {
    collection,
    insert: (row) => write(`insert`, row),
    update: (row) => write(`update`, row),
    remove: (row) => write(`delete`, row),
  }
}

function makeDeferredSource<
  T extends { id: string },
>(): DeferredSourceHandle<T> {
  const collection = createCollection(
    mockSyncCollectionOptionsNoInitialState<T>({
      id: `conformance-solid-${sourceSeq++}`,
      getKey: (r) => r.id,
    }),
  )
  collection.startSyncImmediate()
  const write = writer<T>(collection)
  return {
    collection,
    insert: (row) => write(`insert`, row),
    update: (row) => write(`update`, row),
    remove: (row) => write(`delete`, row),
    emit: (rows) => {
      collection.utils.begin()
      rows.forEach((value) => collection.utils.write({ type: `insert`, value }))
      collection.utils.commit()
    },
    markReady: () => collection.utils.markReady(),
  }
}

function makePrecreated(
  build: QueryBuild,
  opts?: { startSync?: boolean; gcTime?: number },
) {
  const collection = createLiveQueryCollection({
    query: build as any,
    startSync: opts?.startSync ?? true,
    gcTime: opts?.gcTime,
  })
  return { collection }
}

function makeErrorSource(kind: `fail` | `crash`) {
  return makeSharedErrorSource(
    createCollection,
    `conformance-solid-err-${sourceSeq++}`,
    kind,
  )
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 10))
}

export function makeHandle(
  getResult: () => any,
  dispose: () => void,
): LiveQueryHandle {
  return {
    collection: () => getResult()?.collection ?? null,
    current(): ConformanceResult {
      const result = getResult()
      return expectResultSurface({
        data: result?.(),
        state: result?.state,
        status: result?.status,
        isReady: result?.isReady,
        isLoadingError: result?.isLoadingError,
        isCrashed: result?.isCrashed,
        isSyncError: result?.isSyncError,
        // solid-db exposes no `isEnabled`; derive it from status (status-derived).
        isEnabled: result?.status !== `disabled`,
        health: result?.health,
      })
    },
    // The hook's flags are getters that do not read the resource, so they
    // stay readable when reading `data` throws for an <ErrorBoundary>.
    statusSurface() {
      const result = getResult()
      return {
        status: result?.status,
        isReady: result?.isReady,
        isLoadingError: result?.isLoadingError,
        isCrashed: result?.isCrashed,
        isSyncError: result?.isSyncError,
        health: result?.health,
      }
    },
    flush: settle,
    async apply(fn: () => void) {
      fn()
      await settle()
    },
    unmount() {
      dispose()
    },
  }
}

export function inRoot(fn: () => any): { getResult: () => any; dispose: () => void } {
  let result: any
  let dispose!: () => void
  withScopeSetup(
    () =>
      createRoot((d) => {
        dispose = d
        result = fn()
      }),
    () => dispose(),
  )
  return { getResult: () => result, dispose }
}

function mount(build: QueryBuild) {
  const { getResult, dispose } = inRoot(() => useLiveQuery(build as any))
  return makeHandle(getResult, dispose)
}

function mountCollection(collection: any) {
  // Solid accepts a pre-created collection via an accessor.
  const { getResult, dispose } = inRoot(() => useLiveQuery(() => collection))
  return makeHandle(getResult, dispose)
}

function mountConfig(
  build: QueryBuild,
  opts?: Parameters<LiveQueryDriver[`mountConfig`]>[1],
) {
  // Solid accepts the config-object form via an accessor.
  const { getResult, dispose } = inRoot(() =>
    useLiveQuery(() => ({ query: build, ...opts })),
  )
  return makeHandle(getResult, dispose)
}

function mountDisabled() {
  // Disabled: an accessor returning null.
  const { getResult, dispose } = inRoot(() => useLiveQuery(() => null))
  return makeHandle(getResult, dispose)
}

function mountControllable<P>(
  build: (q: any, param: P) => any,
  initial: P,
  opts?: { pool?: PooledLiveQueries },
): ControllableHandle<P> {
  const [param, setParam] = createSignal<P>(initial)
  const published = createPublicationLog()
  const { getResult, dispose } = inRoot(() => {
    const query =
      opts?.pool !== undefined
        ? // Reading param() in the config accessor makes Solid recompute on change.
          useLiveQuery(() => {
            const value = param()
            return { query: (q: any) => build(q, value), pool: opts.pool }
          })
        : // Reading param() inside the query fn makes Solid recompute on change.
          useLiveQuery((q: any) => build(q, param()))
    // Solid renders the value each render effect reads.
    createRenderEffect(
      () => [query(), query.state] as const,
      ([rows, state]) => published.record(rows, state),
    )
    return query
  })
  const handle = makeHandle(getResult, dispose)
  return {
    ...handle,
    publications: published.values,
    statePublications: published.stateValues,
    async setParam(next: P, observe?: () => void) {
      setParam(next)
      // Solid 2 propagates on flush: apply the change now so the first paint
      // after it has run the framework's reactive work, but no later task.
      flush()
      observe?.()
      published.record(getResult()(), getResult().state)
      await settle()
    },
  }
}

export const solidDriver: LiveQueryDriver = {
  name: `solid`,
  parameterObservationCut: `synchronous reactive propagation`,
  // Reactive reads decide when the query compiles again.
  comparesQueryIdentity: false,
  disabledRepresentation: `empty-reactive`,
  ops: { eq, gt, count, sum, coalesce, groupKeys, createOptimisticAction },
  indexTypes: { basic: BasicIndex, btree: BTreeIndex },
  makeSource,
  wrapSnapshotValue: <T extends object>(value: T) => createStore(value)[0],
  makeDeferredSource,
  makeLaggingSource: <T extends { id: string }>() =>
    makeLaggingSource<T>(
      createCollection,
      `conformance-solid-lagging-${sourceSeq++}`,
    ),
  makeSyncSource: <T extends { id: string }>(data: ReadonlyArray<T>) =>
    makeSyncSource<T>(
      createCollection,
      `conformance-solid-health-${sourceSeq++}`,
      data,
    ),
  makePrecreated,
  makeErrorSource,
  mount,
  mountControllable,
  mountCollection,
  mountConfig,
  mountDisabled,
  // solid-db routes errors through its createResource/Suspense path: reading an
  // errored query throws (CollectionStateError) for an <ErrorBoundary> to catch,
  // rather than exposing a readable isLoadingError flag. That's a framework idiom, not a
  // gap — the error-status scenario is parametrized to assert it via the boundary.
  errorSurface: `throw`,
  limits: [],
  features: { serverSnapshot: false, suspense: true, pooledEqFilters: true },
}

