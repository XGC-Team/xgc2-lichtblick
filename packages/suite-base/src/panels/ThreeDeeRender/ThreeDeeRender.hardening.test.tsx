/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

import "@testing-library/jest-dom";
import { act, render } from "@testing-library/react";
import React from "react";

import { BuiltinPanelExtensionContext } from "@lichtblick/suite-base/components/PanelExtensionAdapter";
import { useAnalytics } from "@lichtblick/suite-base/context/AnalyticsContext";
import { flushBeforeLayoutSwitch } from "@lichtblick/suite-base/services/LayoutManager/layoutSaveCoordinator";
import { hasPendingCameraEdits } from "@lichtblick/suite-base/services/LayoutManager/pendingCameraEdits";

import { Renderer } from "./Renderer";
import type { RendererOverlay } from "./RendererOverlay";
import { ThreeDeeRender } from "./ThreeDeeRender";
import { DEFAULT_CAMERA_STATE } from "./camera";
import type { ThreeDeeRenderProps } from "./types";

jest.mock("./ModelCache", () => ({ ModelCache: jest.fn() }));
jest.mock("./SceneExtensionConfig", () => ({ DEFAULT_SCENE_EXTENSION_CONFIG: {} }));
jest.mock("@lichtblick/suite-base/context/AnalyticsContext", () => ({ useAnalytics: jest.fn() }));
jest.mock("@lichtblick/suite-base/theme/ThemeProvider", () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock("./RendererOverlay", () => ({
  RendererOverlay: (_props: React.ComponentProps<typeof RendererOverlay>) => (
    <div data-testid="renderer-overlay" />
  ),
}));

const createMockRenderer = () => {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  let currentCamera = { ...DEFAULT_CAMERA_STATE };
  return {
    dispose: jest.fn(),
    config: { cameraState: currentCamera, scene: {} },
    sceneExtensions: new Map(),
    setTopics: jest.fn(),
    setParameters: jest.fn(),
    setCurrentTime: jest.fn(),
    handleSeek: jest.fn(),
    setColorScheme: jest.fn(),
    handleAllFramesMessages: jest.fn().mockReturnValue(false),
    addMessageEvent: jest.fn(),
    setCameraState: jest.fn((next) => {
      currentCamera = { ...next };
    }),
    updateConfig: jest.fn(),
    getCameraState: jest.fn(() => currentCamera),
    setCanvasVisibility: jest.fn(),
    setSettingsConsumerState: jest.fn(),
    clear: jest.fn(),
    animationFrame: jest.fn(),
    queueThrottledAnimationFrame: jest.fn(),
    setMaxFrameRate: jest.fn(),
    addListener: jest.fn((event: string, listener: (...args: unknown[]) => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    }),
    removeListener: jest.fn((event: string, listener: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(listener);
    }),
    emit(event: string, ...args: unknown[]) {
      for (const listener of listeners.get(event) ?? []) {
        listener(...args);
      }
    },
    topicSubscriptions: new Map(),
    schemaSubscriptions: new Map(),
    settings: {
      handleAction: jest.fn(),
      tree: jest.fn().mockReturnValue({}),
      errors: { on: jest.fn(), off: jest.fn() },
    },
    getDropStatus: jest.fn(),
    handleDrop: jest.fn(),
    setAnalytics: jest.fn(),
    setCustomCameraModels: jest.fn(),
    setCameraSyncError: jest.fn(),
    followFrameId: "world",
    fixedFrameId: "world",
    ros: false,
    currentTime: 0n,
    measurementTool: {
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      startMeasuring: jest.fn(),
      stopMeasuring: jest.fn(),
    },
    publishClickTool: {
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
      setPublishClickType: jest.fn(),
      publishClickType: "point",
    },
    settleVideoDecodes: jest.fn().mockResolvedValue(undefined),
  };
};

jest.mock("./Renderer", () => ({
  Renderer: jest.fn().mockImplementation(() => createMockRenderer()),
}));

describe("ThreeDeeRender Stage 1+2 hardening gates", () => {
  const mockedRenderer = jest.mocked(Renderer);

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    (useAnalytics as jest.Mock).mockReturnValue({ logEvent: jest.fn() });
    HTMLCanvasElement.prototype.getContext = jest.fn().mockReturnValue({
      canvas: document.createElement("canvas"),
      drawArrays: jest.fn(),
      clearColor: jest.fn(),
      clear: jest.fn(),
      viewport: jest.fn(),
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function makeContext(
    initialState: Record<string, unknown> = {},
    subscribeMock = jest.fn(),
  ): BuiltinPanelExtensionContext {
    return {
      initialState,
      saveState: jest.fn(),
      watch: jest.fn(),
      onRender: undefined,
      subscribe: subscribeMock,
      unsubscribeAll: jest.fn(),
      updatePanelSettingsEditor: jest.fn(),
      setDefaultPanelTitle: jest.fn(),
      unstable_fetchAsset: jest.fn(),
      unstable_setMessagePathDropConfig: jest.fn(),
      unstable_subscribeMessageRange: jest.fn(),
      dataSourceProfile: "ros1",
      layout: { addPanel: jest.fn() },
      setVariable: jest.fn(),
      setSharedPanelState: jest.fn(),
      advertise: jest.fn(),
      unadvertise: jest.fn(),
      publish: jest.fn(),
      subscribeAppSettings: jest.fn(),
    } as unknown as BuiltinPanelExtensionContext;
  }

  it("emits ZERO saveState calls during 30s continuous camera orbit and commits ONCE after settle", () => {
    const context = makeContext();
    const props: ThreeDeeRenderProps = {
      context,
      interfaceMode: "3d",
      testOptions: {},
      customCameraModels: new Map(),
    };
    const view = render(<ThreeDeeRender {...props} />);
    const renderer = mockedRenderer.mock.results[0]!.value as ReturnType<typeof createMockRenderer>;
    act(() => {
      jest.advanceTimersByTime(200);
    });
    (context.saveState as jest.Mock).mockClear();

    // Simulate 60 seconds / 600 continuous cameraMove events at 100 ms intervals:
    for (let i = 1; i <= 300; i++) {
      renderer.setCameraState({ ...DEFAULT_CAMERA_STATE, distance: 20 + i * 0.1 });
      act(() => {
        renderer.emit("cameraMove", renderer);
        jest.advanceTimersByTime(100);
      });
    }

    // ZERO saves during continuous motion, while renderer.config.cameraState stays live in RAM
    // (so resize / 2D-toggle / settings edits never snap back to a stale pre-drag pose)!
    expect(context.saveState).not.toHaveBeenCalled();
    expect(renderer.config.cameraState.distance).toBeCloseTo(50);

    // After input settles (1500 ms settle fires setConfig, then 100 ms throttledSave commits):
    act(() => {
      jest.advanceTimersByTime(1550);
    });
    act(() => {
      jest.advanceTimersByTime(150);
    });
    expect(context.saveState).toHaveBeenCalledTimes(1);
    expect((context.saveState as jest.Mock).mock.calls[0]![0].cameraState.distance).toBeCloseTo(50);

    view.unmount();
  });

  it("keeps intermediate poses out of unrelated renderer settings notifications", () => {
    const context = makeContext();
    render(
      <ThreeDeeRender
        context={context}
        interfaceMode="3d"
        testOptions={{}}
        customCameraModels={new Map()}
      />,
    );
    const renderer = mockedRenderer.mock.results[0]!.value as ReturnType<
      typeof createMockRenderer
    >;
    act(() => {
      jest.advanceTimersByTime(200);
    });
    const save = jest.mocked(context.saveState);
    save.mockClear();
    act(() => {
      renderer.setCameraState({ ...DEFAULT_CAMERA_STATE, distance: 43 });
      renderer.emit("cameraMove", renderer);
      renderer.emit("configChange", renderer);
      renderer.emit("settingsTreeChange", renderer);
      jest.advanceTimersByTime(200);
    });
    expect(save).not.toHaveBeenCalled();
    act(() => {
      renderer.config = { ...renderer.config, scene: { maxFrameRate: 15 } };
      renderer.emit("configChange", renderer);
    });
    act(() => {
      jest.advanceTimersByTime(150);
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cameraState: expect.objectContaining({
          distance: DEFAULT_CAMERA_STATE.distance,
        }),
        scene: { maxFrameRate: 15 },
      }),
    );
    expect(renderer.config.cameraState.distance).toBe(43);
    act(() => {
      jest.advanceTimersByTime(1500);
    });
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cameraState: expect.objectContaining({ distance: 43 }),
        scene: { maxFrameRate: 15 },
      }),
    );
  });

  it("keeps a synchronized peer pose in memory across local panel settings edits", () => {
    const context = makeContext({ scene: { syncCamera: true } });
    render(
      <ThreeDeeRender
        context={context}
        interfaceMode="3d"
        testOptions={{}}
        customCameraModels={new Map()}
      />,
    );
    const renderer = mockedRenderer.mock.results[0]!.value as ReturnType<
      typeof createMockRenderer
    >;
    act(() => {
      jest.advanceTimersByTime(200);
    });
    const save = jest.mocked(context.saveState);
    save.mockClear();
    const peer = { ...DEFAULT_CAMERA_STATE, distance: 48 };
    act(() => {
      context.onRender?.(
        {
          sharedPanelState: {
            cameraState: peer,
            followMode: "follow-pose",
            followTf: "world",
          },
        },
        jest.fn(),
      );
    });
    expect(renderer.config.cameraState.distance).toBe(48);
    expect(save).not.toHaveBeenCalled();
    act(() => {
      renderer.config = {
        ...renderer.config,
        scene: { syncCamera: true, maxFrameRate: 15 },
      };
      renderer.emit("configChange", renderer);
    });
    act(() => {
      jest.advanceTimersByTime(2000);
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cameraState: expect.objectContaining({
          distance: DEFAULT_CAMERA_STATE.distance,
        }),
        scene: { syncCamera: true, maxFrameRate: 15 },
      }),
    );
    expect(renderer.config.cameraState.distance).toBe(48);
  });

  it("flushes an unsettled camera pose immediately on unmount without losing the final view", () => {
    const context = makeContext();
    const props: ThreeDeeRenderProps = {
      context,
      interfaceMode: "3d",
      testOptions: {},
      customCameraModels: new Map(),
    };
    const view = render(<ThreeDeeRender {...props} />);
    const renderer = mockedRenderer.mock.results[0]!.value as ReturnType<typeof createMockRenderer>;
    act(() => {
      jest.advanceTimersByTime(200);
    });
    (context.saveState as jest.Mock).mockClear();

    expect(hasPendingCameraEdits()).toBe(false);
    renderer.setCameraState({ ...DEFAULT_CAMERA_STATE, distance: 37.5 });
    act(() => {
      renderer.emit("cameraMove", renderer);
      expect(hasPendingCameraEdits()).toBe(true);
      jest.advanceTimersByTime(300);
    });
    expect(context.saveState).not.toHaveBeenCalled();

    // Unmounting before the 1500 ms settle timer fires flushes synchronously:
    view.unmount();
    expect(hasPendingCameraEdits()).toBe(false);
    expect(context.saveState).toHaveBeenCalledTimes(1);
    expect((context.saveState as jest.Mock).mock.calls[0]![0].cameraState.distance).toBeCloseTo(
      37.5,
    );
  });

  it("delivers steady-state 60 Hz onRender frames imperatively with ZERO React re-renders", async () => {
    const context = makeContext();
    const props: ThreeDeeRenderProps = {
      context,
      interfaceMode: "3d",
      testOptions: {},
      customCameraModels: new Map(),
    };
    let renderCount = 0;
    const Probe = () => {
      renderCount++;
      return <ThreeDeeRender {...props} />;
    };
    const view = render(<Probe />);
    const renderer = mockedRenderer.mock.results[0]!.value as ReturnType<typeof createMockRenderer>;
    const topics = [{ name: "/tf", schemaName: "tf2_msgs/TFMessage" }];
    const params = new Map();

    // Prime initial metadata frame
    const firstDone = jest.fn();
    act(() => {
      context.onRender!(
        {
          currentTime: { sec: 1, nsec: 0 },
          topics,
          parameters: params,
          currentFrame: [],
          colorScheme: "dark",
        },
        firstDone,
      );
    });
    expect(firstDone).toHaveBeenCalledTimes(1);
    const baselineRenders = renderCount;

    // Drive 120 steady-state live frames (2 seconds @ 60 Hz)
    for (let i = 1; i <= 120; i++) {
      const done = jest.fn();
      act(() => {
        context.onRender!(
          {
            currentTime: { sec: 1, nsec: i * 16_000_000 },
            topics,
            parameters: params,
            currentFrame: [
              {
                topic: "/tf",
                receiveTime: { sec: 1, nsec: i * 16_000_000 },
                message: {},
                schemaName: "tf2_msgs/TFMessage",
                sizeInBytes: 64,
              },
            ],
            colorScheme: "dark",
          },
          done,
        );
      });
      expect(done).toHaveBeenCalledTimes(1);
    }

    expect(renderCount).toBe(baselineRenders);
    expect(renderer.addMessageEvent).toHaveBeenCalledTimes(120);
    expect(renderer.queueThrottledAnimationFrame).toHaveBeenCalled();

    // P1-1: Metadata-only update carrying the same retained currentFrame array must NOT replay messages:
    const retainedFrame = [
      {
        topic: "/tf",
        receiveTime: { sec: 2, nsec: 0 },
        message: {},
        schemaName: "tf2_msgs/TFMessage",
        sizeInBytes: 64,
      },
    ];
    act(() => {
      context.onRender!(
        {
          currentTime: { sec: 2, nsec: 0 },
          topics,
          parameters: params,
          currentFrame: retainedFrame,
          colorScheme: "dark",
        },
        jest.fn(),
      );
    });
    expect(renderer.addMessageEvent).toHaveBeenCalledTimes(121);
    act(() => {
      context.onRender!(
        {
          currentTime: { sec: 2, nsec: 0 },
          topics,
          parameters: params,
          currentFrame: retainedFrame,
          colorScheme: "light",
        },
        jest.fn(),
      );
    });
    expect(renderer.addMessageEvent).toHaveBeenCalledTimes(121);

    // P1-2: Seek drains & starts visible decodes via animationFrame() BEFORE settleVideoDecodes():
    const callOrder: string[] = [];
    let resolveDecode!: () => void;
    renderer.animationFrame.mockImplementationOnce(() => {
      callOrder.push("animationFrame");
    });
    renderer.settleVideoDecodes.mockImplementationOnce(async () => {
      callOrder.push("settleVideoDecodes");
      await new Promise<void>((resolve) => {
        resolveDecode = resolve;
      });
    });
    const seekDone = jest.fn();
    act(() => {
      context.onRender!(
        {
          currentTime: { sec: 3, nsec: 0 },
          didSeek: true,
          topics,
          parameters: params,
          currentFrame: retainedFrame,
          colorScheme: "light",
        },
        seekDone,
      );
    });
    expect(callOrder).toEqual(["animationFrame", "settleVideoDecodes"]);
    expect(seekDone).not.toHaveBeenCalled();
    resolveDecode();
    await Promise.resolve();
    await Promise.resolve();
    expect(seekDone).toHaveBeenCalledTimes(1);

    // P1-3: Synchronous exception in addMessageEvent still invokes done() so pipeline never wedges:
    const throwDone = jest.fn();
    renderer.addMessageEvent.mockImplementationOnce(() => {
      throw new Error("boom");
    });
    expect(() => {
      context.onRender!(
        {
          currentTime: { sec: 4, nsec: 0 },
          topics,
          parameters: params,
          currentFrame: [
            {
              topic: "/tf",
              receiveTime: { sec: 4, nsec: 0 },
              message: {},
              schemaName: "tf2_msgs/TFMessage",
              sizeInBytes: 64,
            },
          ],
          colorScheme: "light",
        },
        throwDone,
      );
    }).toThrow("boom");
    expect(throwDone).toHaveBeenCalledTimes(1);

    view.unmount();
  });

  it("flushes unsettled camera synchronously before layout switch and disables sampling for synchronized Image mode", () => {
    const context = makeContext();
    const view = render(
      <ThreeDeeRender
        context={context}
        interfaceMode="3d"
        testOptions={{}}
        customCameraModels={new Map()}
      />,
    );
    const renderer = mockedRenderer.mock.results[0]!.value as ReturnType<typeof createMockRenderer>;
    act(() => {
      jest.advanceTimersByTime(200);
    });
    (context.saveState as jest.Mock).mockClear();

    renderer.setCameraState({ ...DEFAULT_CAMERA_STATE, distance: 42 });
    act(() => {
      renderer.emit("cameraMove", renderer);
    });
    expect(context.saveState).not.toHaveBeenCalled();

    // P1-4: Pre-switch flush synchronously persists live pose before CurrentLayoutProvider snapshots outgoing layout:
    act(() => {
      renderer.config = { ...renderer.config, scene: { maxFrameRate: 15 } };
      renderer.emit("configChange", renderer);
      flushBeforeLayoutSwitch();
    });
    expect(context.saveState).toHaveBeenCalledTimes(1);
    expect((context.saveState as jest.Mock).mock.calls[0]![0].cameraState.distance).toBeCloseTo(42);
    expect((context.saveState as jest.Mock).mock.calls[0]![0].scene.maxFrameRate).toBe(15);
    view.unmount();

    // P1-7: Synchronized Image mode must NOT request latest-per-render-tick sampling:
    const subscribeMock = jest.fn();
    const imgCtx = makeContext(
      { imageMode: { imageTopic: "/cam/image", synchronize: true } },
      subscribeMock,
    );
    const imgView = render(
      <ThreeDeeRender
        context={imgCtx}
        interfaceMode="image"
        testOptions={{}}
        customCameraModels={new Map()}
      />,
    );
    const imgRenderer = mockedRenderer.mock.results[1]!.value as ReturnType<
      typeof createMockRenderer
    >;
    imgRenderer.schemaSubscriptions.set("sensor_msgs/Image", [
      { shouldSubscribe: () => true, handler: jest.fn() },
    ]);
    act(() => {
      imgCtx.onRender!(
        {
          topics: [{ name: "/cam/image", schemaName: "sensor_msgs/Image" }],
          currentFrame: [],
        },
        jest.fn(),
      );
    });
    const lastSubCall = subscribeMock.mock.calls.at(-1)?.[0] as
      | { topic: string; sampling?: unknown }[]
      | undefined;
    expect(lastSubCall?.[0]?.topic).toBe("/cam/image");
    expect(lastSubCall?.[0]?.sampling).toBeUndefined();
    imgView.unmount();
  });
});
