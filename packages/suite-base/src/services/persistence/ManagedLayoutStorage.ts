// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

import { LayoutID } from "../../context/CurrentLayoutContext";
import { UserProfile } from "../../context/UserProfileStorageContext";
import { ILayoutStorage, Layout, LayoutPutOptions, layoutRevisions } from "../ILayoutStorage";
import type { ManagedChange, ManagedDocumentStorage } from "./ManagedDocumentStore.types";
import { getManagedDocumentStore } from "./ManagedPersistence";

export function managedLayoutKey(namespace: string, id: LayoutID): string {
  return JSON.stringify([namespace, id])!;
}
export class ManagedLayoutStorage implements ILayoutStorage {
  public constructor(private store: ManagedDocumentStorage = getManagedDocumentStore()) {}
  #remember(layout: Layout, revision: string): void {
    layoutRevisions.set(layout, {
      revision,
      reloadAfterConflict: this.store.reloadAfterConflict?.bind(this.store),
    });
  }

  public async list(namespace: string): Promise<readonly Layout[]> {
    return this.#list(namespace);
  }
  #list(namespace: string): readonly Layout[] {
    return this.store
      .records<Layout>("layouts")
      .filter(({ key }) => {
        const identity: unknown = JSON.parse(key);
        return Array.isArray(identity) && identity.length === 2 && identity[0] === namespace;
      })
      .map(({ value, version }) => {
        if (this.store.revision) this.#remember(value, version);
        return value;
      });
  }
  public async get(namespace: string, id: LayoutID): Promise<Layout | undefined> {
    const key = managedLayoutKey(namespace, id);
    const layout = this.store.get<Layout>("layouts", key);
    const revision = this.store.revision?.("layouts", key);
    if (layout && revision != undefined) this.#remember(layout, revision);
    return layout;
  }
  public async put(namespace: string, layout: Layout, options?: LayoutPutOptions): Promise<Layout> {
    await this.putLayouts(namespace, [layout], options);
    return layout;
  }
  public async putLayouts(
    namespace: string,
    layouts: readonly Layout[],
    options?: LayoutPutOptions,
  ): Promise<readonly Layout[]> {
    if (layouts.length === 0) {
      throw new Error("Layout import requires a layout");
    }
    const prepareChanges = (): ManagedChange[] => {
      const previousProfile = this.store.get<UserProfile>("profile", "user") ?? {};
      const profile =
        options?.activate === true
          ? { ...previousProfile, currentLayoutId: layouts.at(-1)!.id }
          : previousProfile;
      const changes: ManagedChange[] = [
        ...layouts.map((layout): ManagedChange => ({
          family: "layouts",
          key: managedLayoutKey(namespace, layout.id),
          value: layout,
          ...(options?.expectedRevision == undefined
            ? {}
            : { expectedRevision: options.expectedRevision }),
        })),
        ...(profile === previousProfile ||
        profile.currentLayoutId === previousProfile.currentLayoutId
          ? []
          : [{ family: "profile" as const, key: "user", value: profile }]),
        ...[...new Set(options?.replaceIds ?? [])]
          .filter((id) => !layouts.some((layout) => layout.id === id))
          .map(
            (id): ManagedChange => ({
              family: "layouts",
              key: managedLayoutKey(namespace, id),
              delete: true,
            }),
          ),
      ];
      return changes;
    };
    if (this.store.revision) {
      const byKey = new Map(
        layouts.map((layout) => [managedLayoutKey(namespace, layout.id), layout]),
      );
      await this.store.commit(prepareChanges, ({ family, key }, revision) => {
        const layout = family === "layouts" ? byKey.get(key) : undefined;
        if (layout) this.#remember(layout, revision);
      });
    } else {
      await this.store.commit(prepareChanges);
    }
    return layouts;
  }
  public async delete(namespace: string, id: LayoutID): Promise<void> {
    await this.store.commit(() => {
      const profile = this.store.get<UserProfile>("profile", "user") ?? {};
      const changes: ManagedChange[] = [];
      if (profile.currentLayoutId === id) {
        const { currentLayoutId: _removed, ...next } = profile;
        changes.push({ family: "profile", key: "user", value: next });
      }
      // Clear the active pointer before deletion, since web batches can stop partway.
      changes.push({ family: "layouts", key: managedLayoutKey(namespace, id), delete: true });
      return changes;
    });
  }
  public async importLayouts({
    fromNamespace,
    toNamespace,
  }: {
    fromNamespace: string;
    toNamespace: string;
  }): Promise<void> {
    if (fromNamespace === toNamespace) {
      throw new Error("Layout import namespaces must differ");
    }
    if (this.#list(fromNamespace).length === 0) {
      return;
    }
    await this.store.commit(() => {
      const source = this.#list(fromNamespace);
      const target = this.#list(toNamespace);
      const names = new Map(target.map((layout) => [layout.name, layout]));
      const identities = new Set(target.map((layout) => layout.id));
      const changes: ManagedChange[] = [];
      const deletions: ManagedChange[] = [];
      const profile = this.store.get<UserProfile>("profile", "user") ?? {};
      let nextProfile = profile;
      for (const layout of source) {
        const duplicate = names.get(layout.name);
        if (!duplicate) {
          if (identities.has(layout.id)) {
            throw new Error("Layout namespace import identity conflict");
          }
          changes.push({
            family: "layouts",
            key: managedLayoutKey(toNamespace, layout.id),
            value: layout,
          });
          names.set(layout.name, layout);
        }
        deletions.push({
          family: "layouts",
          key: managedLayoutKey(fromNamespace, layout.id),
          delete: true,
        });
        if (profile.currentLayoutId === layout.id && duplicate) {
          nextProfile = { ...nextProfile, currentLayoutId: duplicate.id };
        }
      }
      changes.push({ family: "profile", key: "user", value: nextProfile });
      return [...changes, ...deletions];
    });
  }
}
