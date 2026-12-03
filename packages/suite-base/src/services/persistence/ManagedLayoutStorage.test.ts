// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

import { CoreUiDocumentClient } from "./CoreUiDocumentClient";
import { CoreUiDocumentStore } from "./CoreUiDocumentStore";
import { ManagedDocumentStore, type ManagedTransport } from "./ManagedDocumentStore";
import { ManagedRequestError } from "./ManagedDocumentStore.types";
import { layoutRevisions } from "../ILayoutStorage";
import { ManagedLayoutStorage, managedLayoutKey } from "./ManagedLayoutStorage";
import { CoreUiDocumentServer } from "./test/CoreUiDocumentServer";
import LayoutBuilder from "../../testing/builders/LayoutBuilder";

it("restores the working camera and active layout from a fresh page store", async () => {
  const client = new CoreUiDocumentClient(new CoreUiDocumentServer().fetch);
  const store = new CoreUiDocumentStore(client);
  await store.bootstrap();
  const layout = LayoutBuilder.layout({
    id: LayoutBuilder.layoutId("Layout-A"),
    permission: "CREATOR_WRITE",
  });
  layout.working = {
    ...layout.baseline,
    data: { ...layout.baseline.data, configById: { "3D!1": { cameraState: { distance: 7 } } } },
  };
  await new ManagedLayoutStorage(store).put("local", layout, { activate: true });
  const fresh = new CoreUiDocumentStore(client);
  await fresh.bootstrap();
  expect(fresh.get("profile", "user")).toEqual({ currentLayoutId: layout.id });
  expect(
    (await new ManagedLayoutStorage(fresh).get("local", layout.id))?.working?.data.configById[
      "3D!1"
    ],
  ).toEqual({ cameraState: { distance: 7 } });
});

it("refuses a conflicting layout save and reloads the newer layout into the store", async () => {
  const server = new CoreUiDocumentServer();
  const client = new CoreUiDocumentClient(server.fetch);
  const layout = LayoutBuilder.layout({ id: LayoutBuilder.layoutId("a"), name: "old" });
  await client.put("layouts", managedLayoutKey("local", layout.id), layout, "0");
  const store = new CoreUiDocumentStore(client);
  await store.bootstrap();
  await client.put(
    "layouts",
    managedLayoutKey("local", layout.id),
    { ...layout, name: "newer" },
    "1",
  );
  const storage = new ManagedLayoutStorage(store);
  await expect(
    storage.put("local", { ...layout, name: "conflicting" }, { activate: true }),
  ).rejects.toMatchObject({ code: "conflict" });
  expect((await storage.get("local", layout.id))?.name).toBe("newer");
  expect(store.get("profile", "user")).toBeUndefined();
  expect(store.state.error).toMatchObject({ code: "conflict" });
});

it("does not rewrite the shared profile when only the layout changes", async () => {
  const server = new CoreUiDocumentServer();
  const store = new CoreUiDocumentStore(new CoreUiDocumentClient(server.fetch));
  await store.bootstrap();
  const storage = new ManagedLayoutStorage(store);
  const layout = LayoutBuilder.layout({ id: LayoutBuilder.layoutId("camera") });
  await storage.put("local", layout, { activate: true });
  server.requests.length = 0;
  await storage.put("local", { ...layout, name: "camera changed" });
  await storage.put("local", { ...layout, name: "same active layout" }, { activate: true });
  const writes = server.requests.filter(({ options }) => options?.method === "PUT");
  expect(writes).toHaveLength(2);
  expect(writes.every(({ url }) => url.pathname.includes("/layouts/"))).toBe(true);
  expect(store.get("profile", "user")).toEqual({ currentLayoutId: layout.id });
});

it("keeps a successful layout write when profile activation conflicts and refuses import success", async () => {
  const server = new CoreUiDocumentServer();
  const client = new CoreUiDocumentClient(server.fetch);
  const store = new CoreUiDocumentStore(client);
  await store.bootstrap();
  const storage = new ManagedLayoutStorage(store);
  const old = LayoutBuilder.layout({ id: LayoutBuilder.layoutId("old") });
  await storage.put("local", old, { activate: true });
  const profileRevision = store.records("profile")[0]!.version;
  await client.put(
    "profile",
    "user",
    { currentLayoutId: old.id, name: "other tab" },
    profileRevision,
  );
  const next = LayoutBuilder.layout({ id: LayoutBuilder.layoutId("next") });
  await expect(
    storage.putLayouts("local", [next], { activate: true, replaceIds: [old.id] }),
  ).rejects.toMatchObject({ code: "conflict" });
  expect(await storage.get("local", next.id)).toBeDefined();
  expect(await storage.get("local", old.id)).toBeDefined();
  expect(store.get("profile", "user")).toEqual({ currentLayoutId: old.id, name: "other tab" });
});

it("completes scoped replacement, deletion and namespace imports in document order", async () => {
  const store = new CoreUiDocumentStore(new CoreUiDocumentClient(new CoreUiDocumentServer().fetch));
  await store.bootstrap();
  const storage = new ManagedLayoutStorage(store);
  const first = LayoutBuilder.layout({ id: LayoutBuilder.layoutId("first"), name: "view" });
  const last = LayoutBuilder.layout({ id: LayoutBuilder.layoutId("last"), name: "view" });
  await storage.put("local", first, { activate: true });
  await storage.putLayouts("local", [last], { activate: true, replaceIds: [first.id] });
  expect(await storage.get("local", first.id)).toBeUndefined();
  expect(store.get("profile", "user")).toEqual({ currentLayoutId: last.id });
  const duplicate = LayoutBuilder.layout({ id: LayoutBuilder.layoutId("existing"), name: "view" });
  await storage.put("team", duplicate);
  await storage.importLayouts({ fromNamespace: "local", toNamespace: "team" });
  expect(await storage.list("local")).toHaveLength(0);
  expect(store.get("profile", "user")).toEqual({ currentLayoutId: duplicate.id });
  await storage.delete("team", duplicate.id);
  expect(await storage.list("team")).toEqual([]);
  expect(store.get("profile", "user")).toEqual({});
});

it("keeps an active layout when clearing its profile pointer conflicts during deletion", async () => {
  const client = new CoreUiDocumentClient(new CoreUiDocumentServer().fetch);
  const store = new CoreUiDocumentStore(client);
  await store.bootstrap();
  const storage = new ManagedLayoutStorage(store);
  const layout = LayoutBuilder.layout({ id: LayoutBuilder.layoutId("active") });
  await storage.put("local", layout, { activate: true });
  await client.put(
    "profile",
    "user",
    { currentLayoutId: layout.id, name: "other page" },
    store.records("profile")[0]!.version,
  );
  await expect(storage.delete("local", layout.id)).rejects.toMatchObject({ code: "conflict" });
  expect(await storage.get("local", layout.id)).toBeDefined();
  expect(store.get("profile", "user")).toEqual({ currentLayoutId: layout.id, name: "other page" });
});

it("retains source layouts when a namespace import's active-pointer update conflicts", async () => {
  const client = new CoreUiDocumentClient(new CoreUiDocumentServer().fetch);
  const store = new CoreUiDocumentStore(client);
  await store.bootstrap();
  const storage = new ManagedLayoutStorage(store);
  const source = LayoutBuilder.layout({ id: LayoutBuilder.layoutId("source"), name: "view" });
  const target = LayoutBuilder.layout({ id: LayoutBuilder.layoutId("target"), name: "view" });
  await storage.put("local", source, { activate: true });
  await storage.put("team", target);
  await client.put(
    "profile",
    "user",
    { currentLayoutId: source.id, name: "other page" },
    store.records("profile")[0]!.version,
  );
  await expect(
    storage.importLayouts({ fromNamespace: "local", toNamespace: "team" }),
  ).rejects.toMatchObject({ code: "conflict" });
  expect(await storage.get("local", source.id)).toBeDefined();
  expect(store.get("profile", "user")).toEqual({ currentLayoutId: source.id, name: "other page" });
});

it("binds desktop drafts to read revisions across competing clients and queued same-store saves", async () => {
  const original = LayoutBuilder.layout({ id: LayoutBuilder.layoutId("desktop-a") });
  const key = managedLayoutKey("local", original.id);
  let revision = 1;
  let current = original;
  let batches = 0;
  const token = () => ({ database_id: "test", schema: "v1", revision: String(revision) });
  const transport: ManagedTransport = async (request) => {
    if (request.operation === "snapshot" && "families" in request) {
      return {
        token: token(),
        records: request.families.includes("layouts")
          ? [{ key, family: "layouts", version: String(revision), value: current }]
          : [],
      };
    }
    if (request.operation !== "batch" || request.changes.length !== 1)
      throw new Error("Unexpected request");
    ++batches;
    const change = request.changes[0]!;
    expect(Object.keys(change).sort()).toEqual(["expectedVersion", "family", "key", "value"]);
    if (
      change.expectedVersion !== String(revision) ||
      request.expected.revision !== String(revision)
    ) {
      throw new ManagedRequestError("Desktop batch conflict", "conflict", "application_rejected");
    }
    ++revision;
    current = change.value as typeof original;
    return {
      requestId: request.requestId,
      token: token(),
      durability: "sqlite-full",
      versions: [{ key, family: "layouts", version: String(revision) }],
    };
  };
  const first = new ManagedDocumentStore(transport);
  const second = new ManagedDocumentStore(transport);
  await Promise.all([first.bootstrap(), second.bootstrap()]);
  const storage = new ManagedLayoutStorage(first);
  const external = new ManagedLayoutStorage(second);
  const loaded = (await storage.get("local", original.id))!;
  const draft = layoutRevisions.get(loaded)!;
  expect(draft.revision).toBe("1");
  await external.put("local", { ...original, name: "winning client" }, { expectedRevision: "1" });
  await expect(
    storage.put("local", loaded, { expectedRevision: draft.revision }),
  ).rejects.toMatchObject({ code: "conflict" });
  await expect(storage.put("local", loaded)).rejects.toMatchObject({ code: "conflict" });
  expect(batches).toBe(2);
  await draft.reloadAfterConflict!();
  const winner = (await storage.get("local", original.id))!;
  expect(winner.name).toBe("winning client");
  const ownBase = layoutRevisions.get(winner)!.revision;
  expect(ownBase).toBe("2");
  const edit = storage.put(
    "local",
    { ...winner, name: "own update" },
    { expectedRevision: ownBase },
  );
  const obsolete = storage.put(
    "local",
    { ...winner, name: "obsolete edit" },
    { expectedRevision: ownBase },
  );
  const [saved, refused] = await Promise.allSettled([edit, obsolete]);
  expect(saved.status).toBe("fulfilled");
  if (saved.status === "fulfilled") expect(layoutRevisions.get(saved.value)?.revision).toBe("3");
  expect(refused).toMatchObject({
    status: "rejected",
    reason: { code: "conflict", outcome: "not_sent" },
  });
  expect(batches).toBe(3);
  expect(current.name).toBe("own update");
});
