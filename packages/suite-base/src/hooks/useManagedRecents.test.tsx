/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

import { act, renderHook } from "@testing-library/react";

import useManagedRecents from "./useManagedRecents";

let mockMetadata: unknown[] = [];
const mockCommit = jest.fn(async (changes: { value: unknown[] }[]) => {
  mockMetadata = JSON.parse(JSON.stringify(changes[0]!.value)!) as unknown[];
});
jest.mock("@lichtblick/suite-base/services/persistence/ManagedPersistence", () => ({
  getManagedDocumentStore: () => ({
    get: () => JSON.parse(JSON.stringify(mockMetadata)!) as unknown[],
    commit: mockCommit,
  }),
}));
beforeEach(() => {
  mockMetadata = [];
  mockCommit.mockClear();
});
it("a fresh session restores recent file identity and requires a new handle grant", async () => {
  const first = renderHook(() => useManagedRecents());
  const handle = {
    kind: "file",
    name: "trip.mcap",
    getFile: jest.fn(),
  } as unknown as FileSystemFileHandle;
  await act(async () => {
    first.result.current.addRecent({
      type: "file",
      title: "trip.mcap",
      sourceId: "mcap",
      handles: [handle],
    });
    await first.result.current.save();
  });
  expect(first.result.current.recents[0]).toMatchObject({ handles: [handle] });
  expect(mockMetadata[0]).not.toHaveProperty("handles");
  first.unmount();
  const fresh = renderHook(() => useManagedRecents());
  expect(fresh.result.current.recents[0]).toMatchObject({
    type: "file",
    title: "trip.mcap",
    handles: [],
  });
});
it("rapid recent additions wait for the previous acknowledgement before another save", async () => {
  let acknowledged!: () => void;
  mockCommit.mockImplementationOnce(async (changes) => {
    await new Promise<void>((resolve) => {
      acknowledged = resolve;
    });
    mockMetadata = JSON.parse(JSON.stringify(changes[0]!.value)!) as unknown[];
  });
  const recent = renderHook(() => useManagedRecents());
  await act(async () => {
    recent.result.current.addRecent({
      type: "connection",
      title: "first",
      sourceId: "ws",
      extra: { url: "ws://first" },
    });
  });
  act(() => {
    recent.result.current.addRecent({
      type: "connection",
      title: "second",
      sourceId: "ws",
      extra: { url: "ws://second" },
    });
  });
  expect(mockCommit).toHaveBeenCalledTimes(1);
  expect(recent.result.current.recents).toEqual([]);
  await act(async () => {
    acknowledged();
    await recent.result.current.save();
  });
  expect(mockCommit).toHaveBeenCalledTimes(2);
  expect(recent.result.current.recents.map((record) => record.title)).toEqual(["second", "first"]);
});
it("reuses existing matching item id and skips commit when re-opening top-1 identical connection", async () => {
  mockMetadata = [
    {
      id: "existing-conn-1",
      type: "connection",
      sourceId: "foxglove-websocket",
      title: "ws://127.0.0.1:8765",
      extra: { url: "ws://127.0.0.1:8765" },
    },
    {
      id: "existing-conn-2",
      type: "connection",
      sourceId: "foxglove-websocket",
      title: "ws://127.0.0.1:9090",
      extra: { url: "ws://127.0.0.1:9090" },
    },
  ];
  const recent = renderHook(() => useManagedRecents());

  await act(async () => {
    recent.result.current.addRecent({
      type: "connection",
      sourceId: "foxglove-websocket",
      title: "ws://127.0.0.1:8765",
      extra: { url: "ws://127.0.0.1:8765" },
    });
    await recent.result.current.save();
  });

  // Top-1 identical re-open: zero managed commits and original ID preserved.
  expect(mockCommit).not.toHaveBeenCalled();
  expect(recent.result.current.recents[0]?.id).toBe("existing-conn-1");

  // Re-opening position-2 promotes it to position-1 with its original ID preserved, 1 commit.
  await act(async () => {
    recent.result.current.addRecent({
      type: "connection",
      sourceId: "foxglove-websocket",
      title: "ws://127.0.0.1:9090",
      extra: { url: "ws://127.0.0.1:9090" },
    });
    await recent.result.current.save();
  });

  expect(mockCommit).toHaveBeenCalledTimes(1);
  expect(recent.result.current.recents[0]?.id).toBe("existing-conn-2");
  expect(recent.result.current.recents[1]?.id).toBe("existing-conn-1");
});

function connection(url: string) {
  return {
    type: "connection" as const,
    sourceId: "foxglove-websocket",
    title: url,
    extra: { url },
  };
}

it.each(["ws://localhost:42001/ws", "wss://station.example.test/custom/viewer/ws"])(
  "skips the launcher's marked endpoint and preserves a separately selected connection",
  async (sessionUrl) => {
    const durable = connection(new URL("/another/ws", sessionUrl).href);
    document.documentElement.dataset.xgc2ViewerSessionUrl = sessionUrl;
    try {
      const recent = renderHook(() => useManagedRecents());
      await act(async () => {
        recent.result.current.addRecent(connection(sessionUrl));
        await recent.result.current.save();
      });
      expect(mockCommit).not.toHaveBeenCalled();
      await act(async () => {
        recent.result.current.addRecent(durable);
        await recent.result.current.save();
      });
      expect(mockCommit).toHaveBeenCalledTimes(1);
      expect(mockMetadata).toEqual([{ ...durable, id: expect.any(String) }]);
    } finally {
      delete document.documentElement.dataset.xgc2ViewerSessionUrl;
    }
  },
);

it("opening rotating viewer sessions does not create or change managed recent metadata", async () => {
  const recent = renderHook(() => useManagedRecents());
  await act(async () => {
    for (let index = 0; index < 9; index++) {
      const origin = index % 2 === 0 ? "ws://localhost" : "wss://station.example.test";
      const url = `${origin}/api/visualization/viewer/process-${index}/ws?view=3d`;
      recent.result.current.addRecent(connection(url));
      await recent.result.current.save();
    }
  });
  expect(mockCommit).not.toHaveBeenCalled();
  expect(recent.result.current.recents).toEqual([]);
});

it("hides historical session URLs and prunes them with the next genuine recent edit", async () => {
  const stable = connection("ws://localhost:8765/ws");
  const other = connection("wss://station.example.test/custom/ws");
  mockMetadata = [
    {
      ...connection("ws://localhost/api/visualization/process-a/ws"),
      id: "expired",
    },
    { ...stable, id: "stable" },
  ];
  const recent = renderHook(() => useManagedRecents());
  expect(recent.result.current.recents.map((record) => record.id)).toEqual(["stable"]);
  await act(async () => {
    recent.result.current.addRecent({
      ...stable,
      extra: { ...stable.extra, optional: undefined },
    });
    await recent.result.current.save();
  });
  expect(mockCommit).not.toHaveBeenCalled();
  await act(async () => {
    recent.result.current.addRecent(other);
    await recent.result.current.save();
  });
  expect(mockCommit).toHaveBeenCalledTimes(1);
  expect(mockMetadata).toEqual([
    { ...other, id: expect.any(String) },
    { ...stable, id: "stable" },
  ]);
});

it("an identical top open and a second selection in one turn keep the new selection", async () => {
  const stable = connection("ws://localhost:8765");
  const other = connection("wss://station.example.test/stream");
  mockMetadata = [{ ...stable, id: "stable" }];
  const recent = renderHook(() => useManagedRecents());
  await act(async () => {
    recent.result.current.addRecent(stable);
    recent.result.current.addRecent(other);
    await recent.result.current.save();
  });
  expect(mockCommit).toHaveBeenCalledTimes(1);
  expect(recent.result.current.recents.map((record) => record.title)).toEqual([
    other.title,
    stable.title,
  ]);
});

it("reopening a top file keeps the other recents and refreshes the live handle without a write", async () => {
  const file = { type: "file" as const, title: "trip.mcap", sourceId: "mcap" };
  mockMetadata = [
    { ...file, id: "file" },
    { ...connection("wss://station.example.test/stream"), id: "other" },
  ];
  const recent = renderHook(() => useManagedRecents());
  const handle = { kind: "file", name: "trip.mcap" } as FileSystemFileHandle;
  await act(async () => {
    for (let i = 0; i < 12; i++) {
      recent.result.current.addRecent({ ...file, handles: [handle] });
      await recent.result.current.save();
    }
  });
  expect(mockCommit).not.toHaveBeenCalled();
  expect(recent.result.current.recents.map((record) => record.id)).toEqual(["file", "other"]);
  expect(recent.result.current.recents[0]).toMatchObject({ handles: [handle] });
});
