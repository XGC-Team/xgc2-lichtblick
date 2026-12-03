/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { runInThisContext } from "node:vm";

import { act, renderHook, waitFor } from "@testing-library/react";
import { SnackbarProvider, useSnackbar } from "notistack";
import { useEffect } from "react";

import { Condvar } from "@lichtblick/den/async";
import { CurrentLayoutManagedSyncAdapter } from "@lichtblick/suite-base/components/CurrentLayoutManagedSyncAdapter";
import { CurrentLayoutSyncAdapter } from "@lichtblick/suite-base/components/CurrentLayoutSyncAdapter";
import {
  CurrentLayoutActions,
  LayoutData,
  LayoutID,
  LayoutState,
  useCurrentLayoutActions,
  useCurrentLayoutSelector,
} from "@lichtblick/suite-base/context/CurrentLayoutContext";
import LayoutManagerContext from "@lichtblick/suite-base/context/LayoutManagerContext";
import {
  UserProfileStorage,
  UserProfileStorageContext,
} from "@lichtblick/suite-base/context/UserProfileStorageContext";
import AppParametersProvider from "@lichtblick/suite-base/providers/AppParametersProvider";
import CurrentLayoutProvider from "@lichtblick/suite-base/providers/CurrentLayoutProvider";
import {
  BUSY_POLLING_INTERVAL_MS,
  BUSY_POLLING_TIMEOUT_MS,
  MAX_SUPPORTED_LAYOUT_VERSION,
} from "@lichtblick/suite-base/providers/CurrentLayoutProvider/constants";
import LayoutManager from "@lichtblick/suite-base/services/LayoutManager/LayoutManager";
import { CoreUiDocumentClient } from "@lichtblick/suite-base/services/persistence/CoreUiDocumentClient";
import { CoreUiDocumentStore } from "@lichtblick/suite-base/services/persistence/CoreUiDocumentStore";
import {
  ManagedLayoutStorage,
  managedLayoutKey,
} from "@lichtblick/suite-base/services/persistence/ManagedLayoutStorage";
import * as ManagedPersistence from "@lichtblick/suite-base/services/persistence/ManagedPersistence";
import { CoreUiDocumentServer } from "@lichtblick/suite-base/services/persistence/test/CoreUiDocumentServer";
import { ILayoutManager } from "@lichtblick/suite-base/services/ILayoutManager";
import {
  discardXgc2DeferredView,
  mergeManagedLayoutFromUrl,
  takeXgc2DeferredView,
} from "@lichtblick/suite-base/util/xgcManagedLayoutImport";
import { BasicBuilder } from "@lichtblick/test-builders";

import { defaultLayout } from "./defaultLayout";

jest.mock("notistack", () => ({
  ...jest.requireActual("notistack"),
  useSnackbar: jest.fn().mockReturnValue({
    enqueueSnackbar: jest.fn(),
  }),
}));

const TEST_LAYOUT: LayoutData = {
  layout: "ExamplePanel!1",
  configById: {},
  globalVariables: {},
  userNodes: {},
  playbackConfig: {
    speed: 0.2,
  },
};

function mockThrow(name: string) {
  return () => {
    throw new Error(`Unexpected mock function call ${name}`);
  };
}

function makeMockLayoutManager() {
  return {
    supportsSharing: false,
    supportsSyncing: false,
    isBusy: jest.fn().mockReturnValue(false),
    isOnline: false,
    error: undefined,
    on: jest.fn(),
    off: jest.fn(),
    setError: jest.fn(),
    setOnline: jest.fn(),
    getLayouts: jest.fn(),
    getLayout: jest.fn(),
    saveNewLayout: jest.fn().mockImplementation(mockThrow("saveNewLayout")),
    importLayoutFiles: jest.fn().mockImplementation(mockThrow("importLayoutFiles")),
    updateLayout: jest.fn().mockImplementation(mockThrow("updateLayout")),
    deleteLayout: jest.fn().mockImplementation(mockThrow("deleteLayout")),
    overwriteLayout: jest.fn().mockImplementation(mockThrow("overwriteLayout")),
    revertLayout: jest.fn().mockImplementation(mockThrow("revertLayout")),
    makePersonalCopy: jest.fn().mockImplementation(mockThrow("makePersonalCopy")),
    syncWithRemote: jest.fn(),
  };
}
function makeMockUserProfile() {
  return {
    getUserProfile: jest.fn().mockImplementation(mockThrow("getUserProfile")),
    setUserProfile: jest.fn().mockImplementation(mockThrow("setUserProfile")),
  };
}

function renderTest({
  mockLayoutManager,
  mockUserProfile,
  mockAppParameters = {},
  onLayoutVisible,
  managed = false,
}: {
  mockLayoutManager: ILayoutManager;
  mockUserProfile: UserProfileStorage;
  mockAppParameters?: Record<string, string>;
  onLayoutVisible?: (data: LayoutData) => void;
  managed?: boolean;
}) {
  const childMounted = new Condvar();
  const childMountedWait = childMounted.wait();
  const all: Array<{
    actions: CurrentLayoutActions;
    layoutState: LayoutState;
    childMounted: Promise<void>;
  }> = [];
  const { result } = renderHook(
    () => {
      const value = {
        actions: useCurrentLayoutActions(),
        layoutState: useCurrentLayoutSelector((state) => state),
        childMounted: childMountedWait,
      };
      all.push(value);
      useEffect(() => {
        const selected = value.layoutState.selectedLayout;
        if (selected?.data && selected.loading !== true) {
          onLayoutVisible?.(selected.data);
        }
      }, [value.layoutState.selectedLayout]);
      return value;
    },
    {
      wrapper: function Wrapper({ children }) {
        useEffect(() => {
          childMounted.notifyAll();
        }, []);
        return (
          <AppParametersProvider appParameters={mockAppParameters}>
            <SnackbarProvider>
              <LayoutManagerContext.Provider value={mockLayoutManager}>
                <UserProfileStorageContext.Provider value={mockUserProfile}>
                  <CurrentLayoutProvider loaders={[]}>
                    {children}
                    {managed ? <CurrentLayoutManagedSyncAdapter /> : <CurrentLayoutSyncAdapter />}
                  </CurrentLayoutProvider>
                </UserProfileStorageContext.Provider>
              </LayoutManagerContext.Provider>
            </SnackbarProvider>
          </AppParametersProvider>
        );
      },
    },
  );
  return { result, all };
}

describe("CurrentLayoutProvider", () => {
  it.each(["autosave", "outgoing checkpoint"])(
    "a two-client %s 409 followed by navigation never PUTs the refused layout again",
    async (firstSave) => {
      // jsdom omits the Fetch response and structured clone primitives used by the in-memory server.
      const web = runInThisContext("({ Headers, Response, structuredClone })") as Pick<
        typeof globalThis,
        "Headers" | "Response" | "structuredClone"
      >;
      const previous = Object.getOwnPropertyDescriptors(globalThis);
      Object.assign(globalThis, web);
      const server = new CoreUiDocumentServer();
      const clientA = new CoreUiDocumentClient(server.fetch);
      const clientB = new CoreUiDocumentClient(server.fetch);
      const store = new CoreUiDocumentStore(clientA);
      const storeB = new CoreUiDocumentStore(clientB);
      const managedStore = jest
        .spyOn(ManagedPersistence, "getManagedDocumentStore")
        .mockReturnValue(store);
      try {
        const a = "draft-a" as LayoutID;
        const b = "other-b" as LayoutID;
        const layout = {
          id: a,
          name: "A",
          permission: "CREATOR_WRITE" as const,
          baseline: { data: TEST_LAYOUT, savedAt: undefined },
          working: undefined,
          syncInfo: undefined,
        };
        const key = managedLayoutKey("local", a);
        await clientA.put("layouts", key, layout, "0");
        await clientA.put(
          "layouts",
          managedLayoutKey("local", b),
          { ...layout, id: b, name: "B" },
          "0",
        );
        await Promise.all([store.bootstrap(), storeB.bootstrap()]);
        const manager = new LayoutManager({
          local: new ManagedLayoutStorage(store),
          remote: undefined,
        });
        const profile = makeMockUserProfile();
        profile.getUserProfile.mockResolvedValue({ currentLayoutId: a });
        profile.setUserProfile.mockResolvedValue(undefined);
        const { result } = renderTest({
          mockLayoutManager: manager,
          mockUserProfile: profile,
          managed: true,
        });
        await waitFor(() =>
          expect(result.current.layoutState.selectedLayout?.data).toEqual(TEST_LAYOUT),
        );
        const winner = { ...TEST_LAYOUT, globalVariables: { author: "B" } };
        const other = new ManagedLayoutStorage(storeB);
        await other.put("local", {
          ...layout,
          working: { data: winner, savedAt: undefined },
        });
        server.requests.length = 0;
        act(() => {
          result.current.actions.setGlobalVariables({ author: "A" });
          if (firstSave === "outgoing checkpoint") result.current.actions.setSelectedLayoutId(b);
        });
        await waitFor(() => expect(store.state.error).toMatchObject({ code: "conflict" }), {
          timeout: 5000,
        });
        const layoutPuts = () =>
          server.requests.filter(
            ({ options }) =>
              options?.method === "PUT" && JSON.parse(String(options.body)).key === key,
          );
        expect(layoutPuts()).toHaveLength(1); // The refused original CAS.
        act(() => {
          result.current.actions.setGlobalVariables({
            author: "A editing a refused draft",
          });
          result.current.actions.setSelectedLayoutId(b);
        });
        await waitFor(() =>
          expect(result.current.layoutState.selectedLayout).toMatchObject({ id: b, loading: false }),
        );
        expect(layoutPuts()).toHaveLength(1);
        act(() => {
          result.current.actions.setSelectedLayoutId(a);
        });
        await waitFor(() => expect(result.current.layoutState.selectedLayout?.data).toEqual(winner));
        expect(layoutPuts()).toHaveLength(1);
        act(() =>
          result.current.actions.setGlobalVariables({
            author: "explicit new edit",
          }),
        );
        await waitFor(() => expect(layoutPuts()).toHaveLength(2), {
          timeout: 5000,
        });
        expect((await clientB.get("layouts", key))?.body.value).toMatchObject({
          working: { data: { globalVariables: { author: "explicit new edit" } } },
        });
        // A later snapshot in this new session advances from its own previous receipt.
        act(() => {
          result.current.actions.setGlobalVariables({ author: "next local edit" });
          result.current.actions.setSelectedLayoutId(b);
        });
        await waitFor(() => expect(result.current.layoutState.selectedLayout?.id).toBe(b));
        expect(layoutPuts()).toHaveLength(3);
        expect((await clientB.get("layouts", key))?.body.value).toMatchObject({
          working: { data: { globalVariables: { author: "next local edit" } } },
        });
      } finally {
        managedStore.mockRestore();
        for (const key of Object.keys(web) as (keyof typeof web)[]) {
          const descriptor = previous[key];
          if (descriptor) Object.defineProperty(globalThis, key, descriptor);
          else Reflect.deleteProperty(globalThis, key);
        }
      }
    },
    15000,
  );

  it("waits for the old working receipt before queued profile selections and preserves the camera draft", async () => {
    const manager = makeMockLayoutManager();
    const profile = makeMockUserProfile();
    const data = { ...TEST_LAYOUT, configById: { "3D!1": { cameraState: { distance: 20 } } } };
    const layouts = ["a", "b", "c"].map((id) => ({
      id,
      name: id,
      permission: "CREATOR_WRITE",
      baseline: { data, savedAt: undefined },
      working: undefined,
      syncInfo: undefined,
    }));
    manager.getLayouts.mockResolvedValue(layouts);
    manager.getLayout.mockImplementation(async (id: string) =>
      layouts.find((layout) => layout.id === id),
    );
    profile.getUserProfile.mockResolvedValue({ currentLayoutId: "a" });
    const events: string[] = [];
    profile.setUserProfile.mockImplementation(async (value: { currentLayoutId: string }) => {
      events.push(`profile-${value.currentLayoutId}`);
    });
    let acknowledge!: () => void;
    const full = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    manager.updateLayout.mockImplementation(async () => {
      events.push("working-start");
      await full;
      events.push("working-FULL");
      return layouts[0];
    });
    const { result } = renderTest({ mockLayoutManager: manager, mockUserProfile: profile });
    await waitFor(() => {
      expect(result.current.layoutState.selectedLayout?.data).toBe(data);
    });
    act(() => {
      result.current.actions.savePanelConfigs({
        configs: [{ id: "3D!1", config: { cameraState: { distance: 7 } } }],
      });
    });
    act(() => {
      result.current.actions.setSelectedLayoutId("b" as LayoutID);
      result.current.actions.setSelectedLayoutId("c" as LayoutID);
    });
    await waitFor(() => {
      expect(manager.updateLayout).toHaveBeenCalled();
    });
    expect(result.current.layoutState.selectedLayout?.id).toBe("a");
    expect(profile.setUserProfile).not.toHaveBeenCalled();
    await act(async () => {
      acknowledge();
      await full;
    });
    await waitFor(() => {
      expect(result.current.layoutState.selectedLayout?.id).toBe("c");
    });
    expect(events).toEqual(["working-start", "working-FULL", "profile-b", "profile-c"]);
    expect(manager.updateLayout).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "a",
        data: expect.objectContaining({ configById: { "3D!1": { cameraState: { distance: 7 } } } }),
      }),
    );
  });
  const mockLayoutManager = makeMockLayoutManager();
  const mockUserProfile = makeMockUserProfile();

  beforeEach(() => {
    // Default mocks
    mockLayoutManager.getLayout.mockImplementation(async (id: string) =>
      (await mockLayoutManager.getLayouts()).find((layout: { id: string }) => layout.id === id),
    );
    mockUserProfile.setUserProfile.mockResolvedValue(undefined);
    mockLayoutManager.getLayouts.mockImplementation(() => []);
    mockUserProfile.getUserProfile.mockResolvedValue({ currentLayoutId: undefined });
  });

  afterEach(() => {
    (console.warn as jest.Mock).mockClear();
    jest.clearAllMocks();
  });

  it("uses currentLayoutId from UserProfile to load from LayoutStorage", async () => {
    const expectedState: LayoutData = {
      layout: "Foo!bar",
      configById: { "Foo!bar": { setting: 1 } },
      globalVariables: { var: "hello" },
      userNodes: { node1: { name: "node", sourceCode: "node()" } },
      playbackConfig: { speed: 0.1 },
    };
    const condvar = new Condvar();
    const layoutStorageGetCalledWait = condvar.wait();

    mockLayoutManager.getLayouts.mockImplementation(async () => {
      return [
        {
          id: "example",
          name: "Example layout",
          data: { data: expectedState },
          permission: "CREATOR_WRITE",
        },
      ];
    });

    mockLayoutManager.getLayout.mockImplementation(async () => {
      condvar.notifyAll();
      return {
        id: "example",
        name: "Example layout",
        baseline: { updatedAt: new Date(10).toISOString(), data: expectedState },
      };
    });

    mockUserProfile.getUserProfile.mockResolvedValue({ currentLayoutId: "example" });

    const { all } = renderTest({ mockLayoutManager, mockUserProfile });
    await act(async () => {
      await layoutStorageGetCalledWait;
    });

    expect(mockLayoutManager.getLayouts).toHaveBeenCalled();
    expect(all.map((item) => (item instanceof Error ? undefined : item.layoutState))).toEqual([
      { selectedLayout: undefined },
      {
        selectedLayout: {
          loading: false,
          id: "example",
          data: expectedState,
          name: "Example layout",
        },
      },
    ]);
  });

  it("refuses to load an incompatible layout", async () => {
    const expectedState: LayoutData = {
      layout: "Foo!bar",
      configById: { "Foo!bar": { setting: 1 } },
      globalVariables: { var: "hello" },
      userNodes: { node1: { name: "node", sourceCode: "node()" } },
      playbackConfig: { speed: 0.1 },
      version: MAX_SUPPORTED_LAYOUT_VERSION + 1,
    };

    const condvar = new Condvar();
    const layoutStorageGetCalledWait = condvar.wait();

    mockLayoutManager.getLayouts.mockImplementation(async () => {
      return [
        {
          id: "example",
          name: "Example layout",
          data: { data: expectedState },
          permission: "CREATOR_WRITE",
        },
      ];
    });

    mockLayoutManager.getLayout.mockImplementation(async () => {
      condvar.notifyAll();
      return {
        id: "example",
        name: "Example layout",
        baseline: { updatedAt: new Date(10).toISOString(), data: expectedState },
      };
    });

    mockUserProfile.getUserProfile.mockResolvedValue({ currentLayoutId: "example" });

    const { all } = renderTest({ mockLayoutManager, mockUserProfile });
    await act(async () => {
      await layoutStorageGetCalledWait;
    });

    expect(mockLayoutManager.getLayouts).toHaveBeenCalled();
    expect(all.map((item) => (item instanceof Error ? undefined : item.layoutState))).toEqual([
      { selectedLayout: undefined },
      { selectedLayout: undefined },
    ]);
  });

  it("keeps identity of action functions when modifying layout", async () => {
    mockLayoutManager.getLayouts.mockImplementation(async () => {
      return [
        {
          id: "example",
          name: "Test layout",
          baseline: { data: TEST_LAYOUT, savedAt: undefined },
          permission: "CREATOR_WRITE",
        },
      ];
    });

    mockLayoutManager.updateLayout.mockImplementation(async () => {
      return {
        id: "example",
        name: "Test layout",
        baseline: { data: TEST_LAYOUT, updatedAt: new Date(10).toISOString() },
      };
    });
    mockUserProfile.getUserProfile.mockResolvedValue({ currentLayoutId: "example" });

    const { result } = renderTest({
      mockLayoutManager,
      mockUserProfile,
    });
    await act(async () => {
      await result.current.childMounted;
    });
    const actions = result.current.actions;
    expect(result.current.actions).toBe(actions);
    act(() => {
      result.current.actions.savePanelConfigs({
        configs: [{ id: "ExamplePanel!1", config: { foo: "bar" } }],
      });
    });

    expect(result.current.actions.savePanelConfigs).toBe(actions.savePanelConfigs);
  });

  it("selects the first layout in alphabetic order, when there is no selected layout", async () => {
    mockLayoutManager.getLayouts.mockImplementation(async () => {
      return [
        {
          id: "layout1",
          name: "LAYOUT 1",
          baseline: { data: TEST_LAYOUT, savedAt: undefined },
          permission: "CREATOR_WRITE",
        },
        {
          id: "layout2",
          name: "ABC Layout 2",
          baseline: { data: TEST_LAYOUT, savedAt: undefined },
          permission: "CREATOR_WRITE",
        },
      ];
    });

    const { result, all } = renderTest({
      mockLayoutManager,
      mockUserProfile,
    });

    await act(async () => {
      await result.current.childMounted;
    });

    const selectedLayout = all.find((item) => item.layoutState.selectedLayout?.id)?.layoutState
      .selectedLayout?.id;

    expect(selectedLayout).toBeDefined();
    expect(selectedLayout).toBe("layout2");
  });

  it("selects the first org layout, when current layout is not found", async () => {
    mockLayoutManager.getLayouts.mockImplementation(async () => {
      return [
        {
          id: "layout1",
          name: "LAYOUT 1",
          baseline: { data: TEST_LAYOUT, savedAt: undefined },
          permission: "CREATOR_WRITE",
        },
        {
          id: "layout2",
          name: "ORG Layout 2",
          baseline: { data: TEST_LAYOUT, savedAt: undefined },
          permission: "ORG_READ",
        },
      ];
    });
    mockUserProfile.getUserProfile.mockResolvedValue({ currentLayoutId: "nonexistent" });

    const { result, all } = renderTest({
      mockLayoutManager,
      mockUserProfile,
    });

    await act(async () => {
      await result.current.childMounted;
    });

    const selectedLayout = all.find((item) => item.layoutState.selectedLayout?.id)?.layoutState
      .selectedLayout?.id;

    expect(selectedLayout).toBeDefined();
    expect(selectedLayout).toBe("layout2");
  });

  it("selects the first org layout, if any, in alphabetic order, when there is no selected layout", async () => {
    mockLayoutManager.getLayouts.mockImplementation(async () => {
      return [
        {
          id: "layout1",
          name: "ABC Layout 1",
          baseline: { data: TEST_LAYOUT, savedAt: undefined },
          permission: "CREATOR_WRITE",
        },
        {
          id: "layout2",
          name: "DEF Layout 2",
          baseline: { data: TEST_LAYOUT, savedAt: undefined },
          permission: "ORG_READ",
        },
        {
          id: "layout3",
          name: "ABC Layout 3",
          baseline: { data: TEST_LAYOUT, savedAt: undefined },
          permission: "ORG_READ",
        },
      ];
    });

    const { result, all } = renderTest({
      mockLayoutManager,
      mockUserProfile,
    });

    await act(async () => {
      await result.current.childMounted;
    });

    const selectedLayout = all.find((item) => item.layoutState.selectedLayout?.id)?.layoutState
      .selectedLayout?.id;

    expect(selectedLayout).toBeDefined();
    expect(selectedLayout).toBe("layout3");
  });

  it("select a layout through app parameters", async () => {
    const mockAppParameters = { defaultLayout: "LAYOUT 2" };
    mockLayoutManager.getLayouts.mockImplementation(async () => {
      return [
        {
          id: "layout1",
          name: "LAYOUT 1",
          baseline: { data: TEST_LAYOUT, savedAt: undefined },
          permission: "CREATOR_WRITE",
        },
        {
          id: "layout2",
          name: "LAYOUT 2",
          baseline: { data: TEST_LAYOUT, savedAt: undefined },
          permission: "CREATOR_WRITE",
        },
        {
          id: "layout3",
          name: "ABC Layout 3",
          baseline: { data: TEST_LAYOUT, savedAt: undefined },
          permission: "ORG_READ",
        },
      ];
    });

    const { result, all } = renderTest({
      mockLayoutManager,
      mockUserProfile,
      mockAppParameters,
    });

    await act(async () => {
      await result.current.childMounted;
    });

    const selectedLayout = all.find((item) => item.layoutState.selectedLayout?.id)?.layoutState
      .selectedLayout?.id;

    expect(selectedLayout).toBeDefined();
    expect(selectedLayout).toBe("layout2");
    // A ?layout= override is session-only and must not be persisted to the user profile.
    expect(mockUserProfile.setUserProfile).not.toHaveBeenCalled();
  });

  it("prefers the organizational layout when the app parameter name matches multiple layouts", async () => {
    const mockAppParameters = { defaultLayout: "SHARED LAYOUT" };
    mockLayoutManager.getLayouts.mockImplementation(async () => {
      return [
        {
          id: "personal",
          name: "SHARED LAYOUT",
          baseline: { data: TEST_LAYOUT, savedAt: undefined },
          permission: "CREATOR_WRITE",
        },
        {
          id: "org",
          name: "SHARED LAYOUT",
          baseline: { data: TEST_LAYOUT, savedAt: undefined },
          permission: "ORG_READ",
        },
      ];
    });

    const { result, all } = renderTest({
      mockLayoutManager,
      mockUserProfile,
      mockAppParameters,
    });

    await act(async () => {
      await result.current.childMounted;
    });

    const selectedLayout = all.find((item) => item.layoutState.selectedLayout?.id)?.layoutState
      .selectedLayout?.id;

    expect(selectedLayout).toBe("org");
  });

  it("should show a message to the user if the defaultLayout from app parameter is not found", async () => {
    const mockAppParameters = { defaultLayout: BasicBuilder.string() };

    const { result } = renderTest({
      mockLayoutManager,
      mockUserProfile,
      mockAppParameters,
    });

    await act(async () => {
      await result.current.childMounted;
    });

    const { enqueueSnackbar } = useSnackbar();

    expect(enqueueSnackbar).toHaveBeenCalledWith(
      `The layout '${mockAppParameters.defaultLayout}' specified in the app parameters does not exist.`,
      { variant: "warning" },
    );
  });

  describe("Default layout logic", () => {
    function mockBusyTimes(times: number) {
      Array.from({ length: times }).forEach(() => {
        mockLayoutManager.isBusy.mockReturnValueOnce(true);
      });
      mockLayoutManager.isBusy.mockReturnValue(false);
    }

    beforeEach(() => {
      jest.useFakeTimers();
      jest.spyOn(console, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
      jest.useRealTimers();
      (console.warn as jest.Mock).mockRestore();
    });

    it("should resolve immediately if layoutManager is not busy", async () => {
      // Given/When
      mockLayoutManager.isBusy.mockReturnValue(false);

      const { result } = renderTest({ mockLayoutManager, mockUserProfile });

      await act(async () => {
        await result.current.childMounted;
      });

      // Then
      expect(mockLayoutManager.isBusy).toHaveBeenCalled();
      expect(console.warn).not.toHaveBeenCalled();
      expect(mockLayoutManager.getLayouts).toHaveBeenCalled();
    });

    it("should poll until layoutManager is not busy", async () => {
      // Given/When
      const busyCount = 3;
      mockBusyTimes(busyCount);

      const { result } = renderTest({
        mockLayoutManager,
        mockUserProfile,
      });

      await act(async () => {
        await jest.advanceTimersByTimeAsync(busyCount * BUSY_POLLING_INTERVAL_MS);
        await result.current.childMounted;
      });

      // Then
      expect(mockLayoutManager.isBusy).toHaveBeenCalledTimes(4);
      expect(console.warn).not.toHaveBeenCalled();
      expect(mockLayoutManager.getLayouts).toHaveBeenCalled();
    });

    it("should timeout after 5 seconds, log warning and continue as normal", async () => {
      mockLayoutManager.isBusy.mockReturnValue(true); // Always busy

      const { result } = renderTest({
        mockLayoutManager,
        mockUserProfile,
      });

      await act(async () => {
        await jest.advanceTimersByTimeAsync(BUSY_POLLING_TIMEOUT_MS + 100);
        await result.current.childMounted;
      });

      expect(console.warn).toHaveBeenCalledWith(
        `CurrentLayoutProvider: timeout after ${BUSY_POLLING_TIMEOUT_MS}ms, continuing anyway`,
      );
      expect(mockLayoutManager.getLayouts).toHaveBeenCalled();
    });
  });

  describe("Managed layoutUrl seed", () => {
    afterEach(() => {
      jest.restoreAllMocks();
      window.history.replaceState(null, "", "/");
    });

    const panelId = "3D!managed-startup";
    const injectedLayout: LayoutData = {
      ...TEST_LAYOUT,
      layout: panelId,
      configById: {
        [panelId]: {
          cameraState: { distance: 120, phi: 60, thetaOffset: 45 },
          followMode: "follow-none",
          followTf: "world",
          topics: { "/current/pose": { visible: true } },
          layers: {
            "xgc2-urdf-uav1": {
              layerId: "foxglove.Urdf",
              framePrefix: "xgc/robots/uav1/",
              parameter: "/uav1/current_description",
            },
          },
        },
      },
    };
    const savedView = {
      cameraState: { distance: 7, phi: 28, thetaOffset: 71 },
      followMode: "follow-pose",
      followTf: "xgc/robots/uav1/base_link",
    };

    function startupFixture(caseId: string, { saved }: { saved: boolean }) {
      const scope = [`startup-${caseId}`, "lichtblick"] as const;
      window.history.replaceState(
        null,
        "",
        `/?layoutUrl=${encodeURIComponent("http://core.example/layout.json")}&xgc2LayoutScope=${encodeURIComponent(JSON.stringify(scope)!)}`,
      );
      // This is the same module the launcher injects before the provider is imported.
      jest.replaceProperty(defaultLayout, "layout", injectedLayout.layout);
      jest.replaceProperty(defaultLayout, "configById", injectedLayout.configById);
      const parked: LayoutData = {
        ...TEST_LAYOUT,
        layout: panelId,
        metadata: { xgc2LayoutScope: scope },
        configById: {
          [panelId]: {
            ...savedView,
            topics: { "/obsolete/pose": { visible: true } },
            layers: {
              "xgc2-urdf-removed": {
                layerId: "foxglove.Urdf",
                framePrefix: "xgc/robots/removed/",
                parameter: "/obsolete_description",
              },
            },
          },
        },
      };
      const stored = {
        id: "scoped-startup",
        name: "layout",
        permission: "CREATOR_WRITE" as const,
        baseline: {
          data: {
            ...parked,
            configById: { [panelId]: { ...savedView, cameraState: { distance: 99 } } },
          },
          savedAt: "2026-10-17T00:00:00.000Z",
        },
        working: { data: parked, savedAt: "2026-10-18T00:00:00.000Z" },
        syncInfo: undefined,
      };
      const manager = makeMockLayoutManager();
      manager.getLayouts.mockResolvedValue(saved ? [stored] : []);
      manager.getLayout.mockResolvedValue(stored);
      manager.saveNewLayout.mockImplementation(async ({ data }: { data: LayoutData }) => {
        const created = {
          ...stored,
          baseline: { data, savedAt: undefined },
          working: undefined,
        };
        manager.getLayout.mockResolvedValue(created);
        return created;
      });
      manager.updateLayout.mockResolvedValue(stored);
      const profile = makeMockUserProfile();
      profile.setUserProfile.mockResolvedValue(undefined);
      return { scope, parked, manager, profile };
    }

    it("captures the working camera before the first visible managed layout can consume restore", async () => {
      const { scope, parked, manager, profile } = startupFixture("restore-first", { saved: true });
      let firstVisible: LayoutData | undefined;
      let restored: ReturnType<typeof takeXgc2DeferredView>;
      renderTest({
        mockLayoutManager: manager,
        mockUserProfile: profile,
        onLayoutVisible: (data) => {
          if (!firstVisible) {
            firstVisible = data;
            restored = takeXgc2DeferredView(scope, panelId);
          }
        },
      });
      await waitFor(() => {
        expect(firstVisible).toBeDefined();
      });

      expect(restored).toEqual(savedView);
      expect(firstVisible?.configById).toEqual(injectedLayout.configById);
      expect(firstVisible?.metadata).toEqual({ xgc2LayoutScope: scope });
      expect(profile.getUserProfile).not.toHaveBeenCalled();
      expect(profile.setUserProfile).not.toHaveBeenCalled();

      const lateImport = mergeManagedLayoutFromUrl(injectedLayout, parked, scope) as LayoutData;
      expect(lateImport.configById).toEqual(injectedLayout.configById);
      expect(takeXgc2DeferredView(scope, panelId)).toBeUndefined();
    });

    it("leaves the parked camera intact when switching away from an untouched managed preview", async () => {
      const { manager, profile } = startupFixture("switch-preview", {
        saved: true,
      });
      const { result } = renderTest({
        mockLayoutManager: manager,
        mockUserProfile: profile,
      });
      await waitFor(() => {
        expect(result.current.layoutState.selectedLayout?.data).toBeDefined();
      });
      act(() => {
        result.current.actions.setSelectedLayoutId(undefined);
      });
      await waitFor(() => {
        expect(result.current.layoutState.selectedLayout).toBeUndefined();
      });
      expect(manager.updateLayout).not.toHaveBeenCalled();
    });

    it("keeps the injected default for an unsaved scope at first visibility and after late import", async () => {
      const { scope, manager, profile } = startupFixture("no-saved-view", { saved: false });
      let firstVisible: LayoutData | undefined;
      let restored: ReturnType<typeof takeXgc2DeferredView>;
      renderTest({
        mockLayoutManager: manager,
        mockUserProfile: profile,
        onLayoutVisible: (data) => {
          if (!firstVisible) {
            firstVisible = data;
            restored = takeXgc2DeferredView(scope, panelId);
          }
        },
      });
      await waitFor(() => {
        expect(firstVisible).toBeDefined();
      });
      expect(firstVisible?.configById).toEqual(injectedLayout.configById);
      expect(restored).toBeUndefined();
      const lateImport = mergeManagedLayoutFromUrl(injectedLayout, undefined, scope) as LayoutData;
      expect(lateImport.configById).toEqual(injectedLayout.configById);
      expect(takeXgc2DeferredView(scope, panelId)).toBeUndefined();
    });

    it("does not replay a saved camera after manual cancellation and a late managed import", async () => {
      const { scope, parked, manager, profile } = startupFixture("manual-before-import", {
        saved: true,
      });
      let firstVisible: LayoutData | undefined;
      renderTest({
        mockLayoutManager: manager,
        mockUserProfile: profile,
        onLayoutVisible: (data) => {
          if (!firstVisible) {
            firstVisible = data;
            discardXgc2DeferredView(scope, panelId);
          }
        },
      });
      await waitFor(() => {
        expect(firstVisible).toBeDefined();
      });
      expect(firstVisible?.configById).toEqual(injectedLayout.configById);
      expect(takeXgc2DeferredView(scope, panelId)).toBeUndefined();
      mergeManagedLayoutFromUrl(injectedLayout, parked, scope);
      expect(takeXgc2DeferredView(scope, panelId)).toBeUndefined();
    });

    it("seeds the injected default layout instead of restoring a stored layout", async () => {
      // Given a managed embed URL with layoutUrl and an Experiment layout scope
      const scope = JSON.stringify(["exp-1", "lichtblick"])!;
      window.history.replaceState(
        null,
        "",
        `/?layoutUrl=${encodeURIComponent("http://core.example/layout.json")}&xgc2LayoutScope=${encodeURIComponent(scope)}`,
      );
      const manager = makeMockLayoutManager();
      const seededLayout = {
        id: "seeded",
        name: "layout",
        permission: "CREATOR_WRITE",
        baseline: { data: TEST_LAYOUT, savedAt: undefined },
        working: undefined,
        syncInfo: undefined,
      };
      manager.getLayouts.mockResolvedValue([]);
      manager.saveNewLayout.mockResolvedValue(seededLayout);
      manager.getLayout.mockResolvedValue(seededLayout);
      const profile = makeMockUserProfile();
      profile.setUserProfile.mockResolvedValue(undefined);

      // When the provider mounts
      const { result } = renderTest({ mockLayoutManager: manager, mockUserProfile: profile });
      await act(async () => {
        await result.current.childMounted;
      });
      await waitFor(() => {
        expect(result.current.layoutState.selectedLayout?.id).toBe("seeded");
      });

      // Then the injected default layout is seeded with the scope identity, and no
      // stored layout or profile selection is restored first
      expect(manager.saveNewLayout).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "layout",
          permission: "CREATOR_WRITE",
          activate: false,
          data: expect.objectContaining({
            metadata: { xgc2LayoutScope: ["exp-1", "lichtblick"] },
          }),
        }),
      );
      expect(profile.getUserProfile).not.toHaveBeenCalled();
      expect(profile.setUserProfile).not.toHaveBeenCalled();
    });

    it("reuses the stored scoped layout instead of seeding a new one", async () => {
      // Given a managed embed URL and a stored layout carrying the same scope
      const scope = JSON.stringify(["exp-1", "lichtblick"])!;
      window.history.replaceState(
        null,
        "",
        `/?layoutUrl=${encodeURIComponent("http://core.example/layout.json")}&xgc2LayoutScope=${encodeURIComponent(scope)}`,
      );
      const manager = makeMockLayoutManager();
      const scopedLayout = {
        id: "scoped",
        name: "layout",
        permission: "CREATOR_WRITE",
        baseline: {
          data: { ...TEST_LAYOUT, metadata: { xgc2LayoutScope: ["exp-1", "lichtblick"] } },
          savedAt: "2026-10-13T00:00:00.000Z",
        },
        working: undefined,
        syncInfo: undefined,
      };
      const otherLayout = {
        id: "other",
        name: "other",
        permission: "CREATOR_WRITE",
        baseline: { data: TEST_LAYOUT, savedAt: undefined },
        working: undefined,
        syncInfo: undefined,
      };
      manager.getLayouts.mockResolvedValue([otherLayout, scopedLayout]);
      manager.getLayout.mockResolvedValue(scopedLayout);
      const profile = makeMockUserProfile();
      profile.setUserProfile.mockResolvedValue(undefined);

      // When the provider mounts
      const { result } = renderTest({ mockLayoutManager: manager, mockUserProfile: profile });
      await act(async () => {
        await result.current.childMounted;
      });
      await waitFor(() => {
        expect(result.current.layoutState.selectedLayout?.id).toBe("scoped");
      });

      // Then no new layout is seeded
      expect(manager.saveNewLayout).not.toHaveBeenCalled();
      expect(profile.setUserProfile).not.toHaveBeenCalled();
    });

    it("falls back to profile restore when the scope parameter is absent", async () => {
      // Given a layoutUrl without the managed scope parameter
      window.history.replaceState(
        null,
        "",
        `/?layoutUrl=${encodeURIComponent("http://core.example/layout.json")}`,
      );
      const manager = makeMockLayoutManager();
      const stored = {
        id: "stored",
        name: "stored",
        permission: "CREATOR_WRITE",
        baseline: { data: TEST_LAYOUT, savedAt: undefined },
        working: undefined,
        syncInfo: undefined,
      };
      manager.getLayouts.mockResolvedValue([stored]);
      manager.getLayout.mockResolvedValue(stored);
      const profile = makeMockUserProfile();
      profile.getUserProfile.mockResolvedValue({ currentLayoutId: "stored" });

      // When the provider mounts
      const { result } = renderTest({ mockLayoutManager: manager, mockUserProfile: profile });
      await act(async () => {
        await result.current.childMounted;
      });
      await waitFor(() => {
        expect(result.current.layoutState.selectedLayout?.id).toBe("stored");
      });

      // Then the managed seed path is skipped
      expect(manager.saveNewLayout).not.toHaveBeenCalled();
    });
  });

  describe("Fallback Default layout creation", () => {
    it("creates a personal Default layout when no layouts exist", async () => {
      // Given a layout manager with no existing layouts and a user profile without a selection
      const localOnlyManager = makeMockLayoutManager();
      localOnlyManager.getLayouts.mockResolvedValue([]);
      localOnlyManager.saveNewLayout.mockResolvedValue({
        id: "new-default",
        name: "Default",
        baseline: { data: TEST_LAYOUT, updatedAt: new Date(10).toISOString() },
      });
      mockUserProfile.getUserProfile.mockResolvedValue({ currentLayoutId: undefined });

      // When the provider initializes
      const { result } = renderTest({ mockLayoutManager: localOnlyManager, mockUserProfile });
      await act(async () => {
        await result.current.childMounted;
      });

      // Then a personal Default layout is created
      expect(localOnlyManager.saveNewLayout).toHaveBeenCalledWith(
        expect.objectContaining({ name: "Default", permission: "CREATOR_WRITE" }),
      );
    });
  });
});
