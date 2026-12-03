// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

import { useEffect, useRef } from "react";

import {
  type LayoutID,
  useCurrentLayoutActions,
  useCurrentLayoutSelector,
} from "@lichtblick/suite-base/context/CurrentLayoutContext";
import { useLayoutManager } from "@lichtblick/suite-base/context/LayoutManagerContext";
import type { Layout } from "@lichtblick/suite-base/services/ILayoutStorage";
import LayoutManager from "@lichtblick/suite-base/services/LayoutManager/LayoutManager";
import { saveLayoutIfChanged } from "@lichtblick/suite-base/services/LayoutManager/layoutSaveCoordinator";
import {
  hasPendingCameraEdits,
  subscribePendingCameraEdits,
} from "@lichtblick/suite-base/services/LayoutManager/pendingCameraEdits";
import { isLayoutEqual } from "@lichtblick/suite-base/services/LayoutManager/utils/isLayoutEqual";
import { CoreUiDocumentStore } from "@lichtblick/suite-base/services/persistence/CoreUiDocumentStore";
import { EphemeralDocumentStore } from "@lichtblick/suite-base/services/persistence/EphemeralDocumentStore";
import { ManagedRequestError } from "@lichtblick/suite-base/services/persistence/ManagedDocumentStore.types";
import { managedLayoutKey } from "@lichtblick/suite-base/services/persistence/ManagedLayoutStorage";
import { getManagedDocumentStore } from "@lichtblick/suite-base/services/persistence/ManagedPersistence";

const SETTLE_MS = 1500;

export function CurrentLayoutManagedSyncAdapter(): null {
  const current = useCurrentLayoutSelector((state) => state.selectedLayout);
  const { getCurrentLayoutState } = useCurrentLayoutActions();
  const manager = useLayoutManager();
  const store = getManagedDocumentStore();
  const cameraLayout = useRef<LayoutID>();
  const lastFailure = useRef(store.state.error);
  useEffect(
    () =>
      store.subscribe(() => {
        if (store.state.error) {
          lastFailure.current = store.state.error;
        }
      }),
    [store],
  );
  useEffect(() => {
    if (current?.edited !== true || current.data == undefined || current.loading === true) {
      return;
    }
    const { id, data } = current;
    const priorError = lastFailure.current;
    let active = true;
    // The provider checkpoints the outgoing draft before switching. A superseded
    // timer or queued save must never overwrite that checkpoint or a later edit.
    const isCurrent = () =>
      active &&
      getCurrentLayoutState().selectedLayout === current &&
      lastFailure.current === priorError;
    const timer = setTimeout(() => {
      void saveLayoutIfChanged(manager, id, data, isCurrent, current.draftOrigin).catch((error: unknown) => {
        manager.setError(error instanceof Error ? error : new Error(String(error)));
      });
    }, SETTLE_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [current, getCurrentLayoutState, manager]);
  useEffect(() => {
    if (store instanceof EphemeralDocumentStore) {
      return;
    }
    const shouldGuardUnload = () => {
      const selected = getCurrentLayoutState().selectedLayout;
      if (hasPendingCameraEdits()) {
        cameraLayout.current = selected?.id;
        return true;
      }
      const { pending, error } = store.state;
      if (pending > 0) {
        return true;
      }
      // Recovery permits a page reload. A different document's conflict cannot
      // acknowledge a staged camera in this layout.
      const conflict =
        store instanceof CoreUiDocumentStore &&
        error instanceof ManagedRequestError &&
        error.code === "conflict";
      if (
        selected?.edited &&
        selected.data &&
        (!conflict || cameraLayout.current === selected.id)
      ) {
        const saved =
          store.get<Layout>(
            "layouts",
            managedLayoutKey(
              LayoutManager.LOCAL_STORAGE_NAMESPACE,
              selected.id,
            ),
          ) ??
          store
            .records<Layout>("layouts")
            .find(({ value }) => value.id === selected.id)?.value;
        if (
          !saved ||
          !isLayoutEqual(
            saved.working?.data ?? saved.baseline.data,
            selected.data,
          )
        ) {
          return true;
        }
      }
      cameraLayout.current = undefined;
      return error != undefined && !conflict;
    };
    const guard = (event: BeforeUnloadEvent) => {
      if (shouldGuardUnload()) {
        event.preventDefault();
      }
    };
    const refresh = () => {
      if (shouldGuardUnload()) {
        window.addEventListener("beforeunload", guard);
      } else {
        window.removeEventListener("beforeunload", guard);
      }
    };
    // The last moving panel may checkpoint before React renders the new layout.
    // Read the synchronous provider snapshot and the store receipt at that edge.
    const offCamera = subscribePendingCameraEdits(refresh);
    const offStore = store.subscribe(refresh);
    refresh();
    return () => {
      offCamera();
      offStore();
      window.removeEventListener("beforeunload", guard);
    };
  }, [current, getCurrentLayoutState, store]);
  return null;
}
