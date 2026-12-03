// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

import type { LayoutID } from "@lichtblick/suite-base/context/CurrentLayoutContext";
import type { LayoutData } from "@lichtblick/suite-base/context/CurrentLayoutContext/actions";
import type { ILayoutManager } from "@lichtblick/suite-base/services/ILayoutManager";
import {
  Layout,
  LayoutDraftOrigin,
  layoutRevisions,
} from "@lichtblick/suite-base/services/ILayoutStorage";
import { ManagedRequestError } from "@lichtblick/suite-base/services/persistence/ManagedDocumentStore.types";
import { isLayoutEqual } from "@lichtblick/suite-base/services/LayoutManager/utils/isLayoutEqual";

export class LayoutDraftConflict extends ManagedRequestError {
  public constructor(public readonly layoutId: LayoutID) {
    super(
      "A newer layout was saved. Reload the saved version to discard this draft and resume editing.",
      "conflict",
    );
  }
}

export function draftForLayout(layout: Layout): LayoutDraftOrigin | undefined {
  const snapshot = layoutRevisions.get(layout);
  return snapshot == undefined ? undefined : { ...snapshot, refused: false };
}

const saveTails = new WeakMap<ILayoutManager, Promise<void>>();
const beforeLayoutSwitchFlushes = new Set<() => void>();

/**
 * Registers a synchronous pre-switch flush callback (e.g. an active 3D panel's
 * unsettled interactive camera pose) to run before CurrentLayoutProvider snapshots
 * the outgoing layout and marks it loading.
 */
export function registerBeforeLayoutSwitchFlush(flush: () => void): () => void {
  beforeLayoutSwitchFlushes.add(flush);
  return () => {
    beforeLayoutSwitchFlushes.delete(flush);
  };
}

/** Runs all registered pre-switch flushes synchronously before capturing an outgoing layout. */
export function flushBeforeLayoutSwitch(): void {
  for (const flush of [...beforeLayoutSwitchFlushes]) {
    flush();
  }
}

/**
 * Serializes working-layout commits per LayoutManager so debounced sync saves
 * and outgoing layout-switch flushes share ONE FIFO chain, re-checking equality
 * against the freshly committed layout before writing. Active writes always
 * settle before subsequent saves start; stale queued work is skipped via
 * `shouldContinue`.
 */
export async function saveLayoutIfChanged(
  manager: ILayoutManager,
  id: LayoutID,
  data: LayoutData,
  shouldContinue?: () => boolean,
  origin?: LayoutDraftOrigin,
): Promise<boolean> {
  const previous = saveTails.get(manager) ?? Promise.resolve();
  let saved = false;
  // Already queued snapshots share a failed receipt. Only a later edit may
  // start a new chain against the state recovered after a conflict.
  const run = previous.then(async () => {
    if (origin?.refused === true || (shouldContinue && !shouldContinue())) {
      return;
    }
    const layout = await manager.getLayout(id);
    if (shouldContinue && !shouldContinue()) {
      return;
    }
    if (origin && (!layout || layoutRevisions.get(layout)?.revision !== origin.revision)) {
      origin.refused = true;
      throw new LayoutDraftConflict(id);
    }
    if (!layout || isLayoutEqual(layout.working?.data ?? layout.baseline.data, data)) {
      return;
    }
    try {
      const result = await manager.updateLayout({
        id,
        data,
        ...(origin == undefined ? {} : { expectedRevision: origin.revision }),
      });
      if (origin) {
        // Carry only our own receipt into later edits of this selection.
        const revision = layoutRevisions.get(result)?.revision;
        if (revision == undefined) throw new Error("Missing layout write receipt");
        origin.revision = revision;
      }
      saved = true;
    } catch (error) {
      if (origin && error instanceof ManagedRequestError && error.code === "conflict") {
        origin.refused = true;
        throw new LayoutDraftConflict(id);
      }
      throw error;
    }
  });
  saveTails.set(manager, run);
  try {
    await run;
    return saved;
  } finally {
    if (saveTails.get(manager) === run) {
      saveTails.delete(manager);
    }
  }
}
