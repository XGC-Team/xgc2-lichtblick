// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

import * as _ from "lodash-es";
import { useCallback, useMemo, useRef, useState } from "react";
import { v4 as uuid } from "uuid";

import { getManagedDocumentStore } from "@lichtblick/suite-base/services/persistence/ManagedPersistence";

type Common = { id: string; sourceId: string; title: string; label?: string };
type Connection = Common & {
  type: "connection";
  extra?: Record<string, string | undefined>;
};
type LocalFile = Common & { type: "file"; handles: FileSystemFileHandle[] };
export type RecentRecord = Connection | LocalFile;
type RecentMetadata = Connection | Omit<LocalFile, "handles">;
type UnsavedRecent = Omit<Connection, "id"> | Omit<LocalFile, "id">;

function isViewerSession(record: RecentMetadata | UnsavedRecent): boolean {
  if (record.type !== "connection" || record.sourceId !== "foxglove-websocket") {
    return false;
  }
  try {
    const url = new URL(record.extra?.url ?? record.title);
    // The launcher marks its own endpoint even on reloads and deployments at "/".
    // The standard proxy path also identifies links saved by older viewer sessions.
    return (
      (url.protocol === "ws:" || url.protocol === "wss:") &&
      ((typeof document !== "undefined" &&
        url.href === document.documentElement.dataset.xgc2ViewerSessionUrl) ||
        /\/api\/visualization\/(?:[^/]+\/)+ws\/?$/u.test(url.pathname))
    );
  } catch {
    return false;
  }
}

function recentMatches(a: UnsavedRecent | RecentRecord, b: UnsavedRecent | RecentRecord): boolean {
  return (
    a.type === b.type &&
    a.sourceId === b.sourceId &&
    (b.type === "file"
      ? a.title === b.title
      : a.type === "connection" &&
        _.isEqual(_.omitBy(a.extra, _.isUndefined), _.omitBy(b.extra, _.isUndefined)))
  );
}

export default function useManagedRecents(): {
  recents: RecentRecord[];
  addRecent: (record: UnsavedRecent) => void;
  save: () => Promise<void>;
} {
  const store = getManagedDocumentStore();
  const [recents, setRecents] = useState<RecentRecord[]>(() =>
    (store.get<RecentMetadata[]>("workspace", "recents") ?? [])
      .filter((record) => !isViewerSession(record))
      .map((record) => (record.type === "file" ? { ...record, handles: [] } : record)),
  );
  const pending = useRef(recents);
  const saving = useRef<Promise<void> | undefined>(undefined);
  const save = useCallback(async (): Promise<void> => {
    saving.current ??= Promise.resolve().then(async () => {
      try {
        let selected: RecentRecord[];
        do {
          selected = pending.current;
          const metadata = selected.map((record) => {
            const common = {
              id: record.id,
              sourceId: record.sourceId,
              title: record.title,
            };
            const label = record.label == undefined ? {} : { label: record.label };
            if (record.type === "file") {
              return { ...common, ...label, type: record.type };
            }
            const extra =
              record.extra == undefined ? {} : { extra: _.omitBy(record.extra, _.isUndefined) };
            return { ...common, ...label, type: record.type, ...extra };
          });
          const acknowledged = (store.get<RecentMetadata[]>("workspace", "recents") ?? []).filter(
            (record) => !isViewerSession(record),
          );
          if (!_.isEqual(acknowledged, metadata)) {
            await store.commit([{ family: "workspace", key: "recents", value: metadata }]);
          }
          setRecents(selected);
        } while (pending.current !== selected);
      } finally {
        saving.current = undefined;
      }
    });
    await saving.current;
  }, [store]);
  const addRecent = useCallback(
    (record: UnsavedRecent) => {
      if (isViewerSession(record)) {
        return;
      }
      const existing = pending.current.find((candidate) => recentMatches(candidate, record));
      const id = existing?.id ?? uuid();
      const rest = pending.current.filter((candidate) => !recentMatches(candidate, record));
      pending.current = [{ ...record, id }, ...rest].slice(0, 5);
      void save().catch((error: unknown) => {
        console.error(error);
      });
    },
    [save],
  );
  return useMemo(() => ({ recents, addRecent, save }), [recents, addRecent, save]);
}
