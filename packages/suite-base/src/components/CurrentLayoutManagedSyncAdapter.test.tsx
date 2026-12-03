/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

import "@testing-library/jest-dom";
import { act, fireEvent, render } from "@testing-library/react";

import { CurrentLayoutManagedSyncAdapter } from "./CurrentLayoutManagedSyncAdapter";
import { saveLayoutIfChanged } from "../services/LayoutManager/layoutSaveCoordinator";
import { setCameraEditPending } from "../services/LayoutManager/pendingCameraEdits";
import { CoreUiDocumentStore } from "../services/persistence/CoreUiDocumentStore";
import { ManagedRequestError } from "../services/persistence/ManagedDocumentStore.types";

let mockCurrent = {
  id: "view",
  edited: false,
  data: { configById: { "3D!1": { cameraState: { distance: 20 } } } },
};
let mockState: { pending: number; error?: Error; uncertainRequestId?: string } = { pending: 0 };
const mockListeners = new Set<() => void>();
const mockUpdate = jest.fn();
const mockSetError = jest.fn();
const mockActions = {
  getCurrentLayoutState: () => ({ selectedLayout: mockCurrent }),
  setSelectedLayoutId: jest.fn(),
};
jest.mock("@lichtblick/suite-base/context/CurrentLayoutContext", () => ({
  useCurrentLayoutSelector: () => mockCurrent,
  useCurrentLayoutActions: () => mockActions,
}));
const createMockManager = () => ({
  getLayout: async () => ({
    baseline: { data: { configById: { "3D!1": { cameraState: { distance: 20 } } } } },
  }),
  updateLayout: mockUpdate,
  setError: mockSetError,
});
let mockManager = createMockManager();
jest.mock("@lichtblick/suite-base/context/LayoutManagerContext", () => ({
  useLayoutManager: () => mockManager,
}));
const mockStore = {
  // eslint-disable-next-line no-restricted-syntax -- The mock exposes the observable commit snapshot.
  get state() {
    return mockState;
  },
  records: () => [
    {
      value: {
        id: "view",
        baseline: { data: { configById: { "3D!1": { cameraState: { distance: 20 } } } } },
      },
    },
  ],
  get: jest.fn(),
  subscribe(listener: () => void) {
    mockListeners.add(listener);
    return () => {
      mockListeners.delete(listener);
    };
  },
};
jest.mock("@lichtblick/suite-base/services/persistence/ManagedPersistence", () => ({
  getManagedDocumentStore: () => mockStore,
}));
beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockManager = createMockManager();
  mockState = { pending: 0 };
  mockCurrent = {
    id: "view",
    edited: false,
    data: { configById: { "3D!1": { cameraState: { distance: 20 } } } },
  };
});
afterEach(() => {
  jest.useRealTimers();
  mockListeners.clear();
  mockStore.get.mockReset();
  Object.setPrototypeOf(mockStore, Object.prototype);
});
it.each([
  true,
  false,
])("permits the automatic conflict reload only for the Core web store: %s", async (core) => {
  if (core) {
    Object.setPrototypeOf(mockStore, CoreUiDocumentStore.prototype);
  }
  const view = render(<CurrentLayoutManagedSyncAdapter />);
  await act(async () => {});
  mockCurrent = {
    ...mockCurrent,
    edited: true,
    data: { configById: { "3D!1": { cameraState: { distance: 7 } } } },
  };
  view.rerender(<CurrentLayoutManagedSyncAdapter />);
  // Recovery can finish and initiate navigation before React rerenders the error.
  mockState = {
    pending: 0,
    error: new ManagedRequestError("UI document revision conflict", "conflict"),
  };
  const unload = new Event("beforeunload", { cancelable: true });
  fireEvent(window, unload);
  expect(unload.defaultPrevented).toBe(!core);
  expect(mockUpdate).not.toHaveBeenCalled();
});
it("pending debounce and unresolved receipt stay silent, and unload never flushes a network write", async () => {
  const view = render(<CurrentLayoutManagedSyncAdapter />);
  await act(async () => {});
  mockCurrent = {
    ...mockCurrent,
    edited: true,
    data: { configById: { "3D!1": { cameraState: { distance: 7 } } } },
  };
  view.rerender(<CurrentLayoutManagedSyncAdapter />);
  expect(view.container).toBeEmptyDOMElement();
  const unload = new Event("beforeunload", { cancelable: true });
  fireEvent(window, unload);
  expect(unload.defaultPrevented).toBe(true);
  expect(mockUpdate).not.toHaveBeenCalled();
  mockUpdate.mockImplementation(async () => {
    mockState = { pending: 1 };
    for (const listener of mockListeners) {
      listener();
    }
    return await new Promise(() => {});
  });
  await act(async () => {
    jest.advanceTimersByTime(1500);
  });
  expect(mockUpdate).toHaveBeenCalledWith({ id: "view", data: mockCurrent.data });
  expect(view.container).toBeEmptyDOMElement();
  view.unmount();
  expect(mockUpdate).toHaveBeenCalledTimes(1);
});
it("guards camera motion immediately and keeps the guard through its own Core receipt", async () => {
  const motion = { current: false };
  const unloadBlocked = () =>
    !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  const notify = () =>
    mockListeners.forEach((listener) => {
      listener();
    });
  let acknowledged = mockCurrent.data;
  mockStore.get.mockImplementation(() => ({
    id: "view",
    baseline: { data: acknowledged },
  }));
  Object.setPrototypeOf(mockStore, CoreUiDocumentStore.prototype);
  const view = render(<CurrentLayoutManagedSyncAdapter />);
  expect(unloadBlocked()).toBe(false);

  // Same browser turn as the first motion. No React rerender or write is required.
  setCameraEditPending(motion, true);
  expect(unloadBlocked()).toBe(true);
  expect(mockUpdate).not.toHaveBeenCalled();
  mockCurrent = {
    ...mockCurrent,
    edited: true,
    data: { configById: { "3D!1": { cameraState: { distance: 31 } } } },
  };
  setCameraEditPending(motion, false); // saveState synchronously installed the selected draft.
  expect(unloadBlocked()).toBe(true);

  // Another document's recovery cannot acknowledge this camera.
  mockState = {
    pending: 0,
    error: new ManagedRequestError("other document", "conflict"),
  };
  notify();
  expect(unloadBlocked()).toBe(true);
  mockState = { pending: 0 };
  notify();

  let release!: () => void;
  mockUpdate.mockImplementationOnce(async () => {
    mockState = { pending: 1 };
    notify();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    acknowledged = mockCurrent.data;
    mockState = { pending: 0 };
    notify();
  });
  view.rerender(<CurrentLayoutManagedSyncAdapter />);
  await act(async () => {
    jest.advanceTimersByTime(1500);
  });
  expect(mockUpdate).toHaveBeenCalledTimes(1);
  expect(unloadBlocked()).toBe(true);
  await act(async () => {
    release();
  });
  expect(unloadBlocked()).toBe(false);
});

it("camera changes arriving during a save coalesce after its receipt", async () => {
  let committed!: () => void;
  mockUpdate
    .mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        committed = resolve;
      });
    })
    .mockResolvedValue(undefined);
  const view = render(<CurrentLayoutManagedSyncAdapter />);
  await act(async () => {});
  for (const distance of [7, 5, 3]) {
    mockCurrent = {
      ...mockCurrent,
      edited: true,
      data: { configById: { "3D!1": { cameraState: { distance } } } },
    };
    view.rerender(<CurrentLayoutManagedSyncAdapter />);
    await act(async () => {
      jest.advanceTimersByTime(1500);
    });
  }
  expect(mockUpdate).toHaveBeenCalledTimes(1);
  await act(async () => {
    committed();
  });
  expect(mockUpdate).toHaveBeenCalledTimes(2);
  expect(mockUpdate).toHaveBeenLastCalledWith({ id: "view", data: mockCurrent.data });
});
it("leaves the outgoing checkpoint to the layout switch and discards its old timer", async () => {
  const view = render(<CurrentLayoutManagedSyncAdapter />);
  await act(async () => {});
  const data = { configById: { "3D!1": { cameraState: { distance: 7 } } } };
  mockCurrent = { id: "view", data, edited: true };
  view.rerender(<CurrentLayoutManagedSyncAdapter />);
  await act(async () => {
    jest.advanceTimersByTime(100);
  });
  mockCurrent = {
    id: "other",
    edited: false,
    data: { configById: { "3D!1": { cameraState: { distance: 20 } } } },
  };
  view.rerender(<CurrentLayoutManagedSyncAdapter />);
  await act(async () => {
    jest.advanceTimersByTime(2000);
  });
  expect(mockUpdate).not.toHaveBeenCalled();
});
it("keeps an unedited managed preview out of the working copy even if its parked camera differs", async () => {
  mockCurrent = {
    ...mockCurrent,
    data: { configById: { "3D!1": { cameraState: { distance: 99 } } } },
  };
  render(<CurrentLayoutManagedSyncAdapter />);
  await act(async () => {
    jest.advanceTimersByTime(10_000);
  });
  const unload = new Event("beforeunload", { cancelable: true });
  fireEvent(window, unload);
  expect(unload.defaultPrevented).toBe(false);
  expect(mockUpdate).not.toHaveBeenCalled();
});

it("checkpoints only the last pose after a continuous four-second gesture", async () => {
  const view = render(<CurrentLayoutManagedSyncAdapter />);
  for (let distance = 1; distance <= 10; distance++) {
    mockCurrent = {
      ...mockCurrent,
      edited: true,
      data: { configById: { "3D!1": { cameraState: { distance } } } },
    };
    view.rerender(<CurrentLayoutManagedSyncAdapter />);
    await act(async () => {
      jest.advanceTimersByTime(400);
    });
  }
  await act(async () => {
    jest.advanceTimersByTime(1099);
  });
  expect(mockUpdate).not.toHaveBeenCalled();
  await act(async () => {
    jest.advanceTimersByTime(1);
  });
  expect(mockUpdate).toHaveBeenCalledTimes(1);
  expect(mockUpdate).toHaveBeenCalledWith({ id: "view", data: mockCurrent.data });
});

it("uses targeted O(1) store.get lookup for local layouts without scanning all stored layouts", async () => {
  mockCurrent = { ...mockCurrent, edited: true };
  const recordsSpy = jest.spyOn(mockStore, "records");
  mockStore.get.mockImplementation((family: string, key: string) =>
    family === "layouts" && key === JSON.stringify(["local", "view"])
      ? {
          id: "view",
          baseline: { data: { configById: { "3D!1": { cameraState: { distance: 20 } } } } },
        }
      : undefined,
  );
  const view = render(<CurrentLayoutManagedSyncAdapter />);
  await act(async () => {});
  expect(mockStore.get).toHaveBeenCalledWith("layouts", JSON.stringify(["local", "view"]));
  expect(recordsSpy).not.toHaveBeenCalled();
  view.unmount();
  recordsSpy.mockRestore();
});
it("discards a pending checkpoint on conflict and allows a subsequent edit", async () => {
  const view = render(<CurrentLayoutManagedSyncAdapter />);
  mockCurrent = {
    ...mockCurrent,
    edited: true,
    data: { configById: { "3D!1": { cameraState: { distance: 9 } } } },
  };
  view.rerender(<CurrentLayoutManagedSyncAdapter />);
  mockState = { pending: 0, error: new ManagedRequestError("stale revision", "conflict") };
  act(() => {
    for (const listener of mockListeners) {
      listener();
    }
  });
  await act(async () => {
    jest.advanceTimersByTime(1500);
  });
  expect(mockUpdate).not.toHaveBeenCalled();
  mockCurrent = {
    ...mockCurrent,
    data: { configById: { "3D!1": { cameraState: { distance: 5 } } } },
  };
  view.rerender(<CurrentLayoutManagedSyncAdapter />);
  await act(async () => {
    jest.advanceTimersByTime(1500);
  });
  expect(mockUpdate).toHaveBeenCalledTimes(1);
  expect(mockUpdate).toHaveBeenCalledWith({ id: "view", data: mockCurrent.data });
});

it("rejects queued layout saves after a failed receipt without replaying stale drafts", async () => {
  const data = { configById: { "3D!1": { cameraState: { distance: 5 } } } } as never;
  const failure = new Error("stale revision");
  mockUpdate.mockRejectedValueOnce(failure).mockResolvedValue(undefined);
  const save = async () => await saveLayoutIfChanged(mockManager as never, "view" as never, data);
  const [first, queued] = await Promise.allSettled([save(), save()]);
  expect([first, queued]).toEqual(Array(2).fill({ status: "rejected", reason: failure }));
  expect(mockUpdate).toHaveBeenCalledTimes(1);
  await expect(save()).resolves.toBe(true);
  expect(mockUpdate).toHaveBeenCalledTimes(2);
});
it("preserves strict FIFO commit order across overlapping saves even when an earlier caller cancels", async () => {
  const committedDistances: number[] = [];
  let firstEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    firstEntered = resolve;
  });
  let releaseFirst!: () => void;
  let storedDistance = 20;
  const manager = {
    getLayout: async () => ({
      baseline: { data: { configById: { "3D!1": { cameraState: { distance: storedDistance } } } } },
    }),
    updateLayout: async ({
      data,
    }: {
      data: { configById: { "3D!1": { cameraState: { distance: number } } } };
    }) => {
      const distance = data.configById["3D!1"].cameraState.distance;
      if (distance === 1) {
        firstEntered();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      storedDistance = distance;
      committedDistances.push(distance);
    },
  };
  let keepSecond = true;
  const makeData = (distance: number) =>
    ({ configById: { "3D!1": { cameraState: { distance } } } }) as never;

  const p1 = saveLayoutIfChanged(manager as never, "view" as never, makeData(1));
  const p2 = saveLayoutIfChanged(
    manager as never,
    "view" as never,
    makeData(2),
    () => keepSecond,
  );
  const p3 = saveLayoutIfChanged(manager as never, "view" as never, makeData(3));
  keepSecond = false;
  await entered;
  expect(committedDistances).toEqual([]);
  releaseFirst();
  await Promise.all([p1, p2, p3]);
  expect(committedDistances).toEqual([1, 3]);
});
