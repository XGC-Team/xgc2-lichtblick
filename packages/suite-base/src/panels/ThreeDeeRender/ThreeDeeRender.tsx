// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as _ from "lodash-es";
import React, {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLatest } from "react-use";
import { DeepPartial } from "ts-essentials";
import { useDebouncedCallback } from "use-debounce";

import Logger from "@lichtblick/log";
import { Time, toNanoSec, compare } from "@lichtblick/rostime";
import {
  Immutable,
  LayoutActions,
  MessageEvent,
  ParameterValue,
  RenderState,
  SettingsTreeAction,
  SettingsTreeNodes,
  Subscription,
  Topic,
} from "@lichtblick/suite";
import { AppSetting } from "@lichtblick/suite-base/AppSetting";
import {
  lastEmbeddedHostVisibility,
  registerEmbeddedCanvasVisibility,
  subscribeEmbeddedHostVisibility,
  subscribeLiveViewPause,
} from "@lichtblick/suite-base/components/EmbeddedParkedSignal";
import {
  EMBEDDED_3D_PANEL_ATTRIBUTE,
  EMBEDDED_NAVIGATION_EVENT,
  XGC2_EMBED_CHANNEL,
  XGC2_EMBED_VERSION,
  embeddedParentOrigin,
  publishNavigationState,
  type EmbeddedNavigationCommand,
} from "@lichtblick/suite-base/components/EmbeddedWorkspaceBridge";
import { useAnalytics } from "@lichtblick/suite-base/context/AnalyticsContext";
import { useEmbeddedWorkspaceControls } from "@lichtblick/suite-base/context/EmbeddedWorkspaceControlsContext";
import {
  WorkspaceContext,
  WorkspaceStoreSelectors,
} from "@lichtblick/suite-base/context/Workspace/WorkspaceContext";
import { DEFAULT_SCENE_EXTENSION_CONFIG } from "@lichtblick/suite-base/panels/ThreeDeeRender/SceneExtensionConfig";
import {
  DEFAULT_FOLLOW_MODE,
  PANEL_STYLE,
  MAX_TRANSFORM_MESSAGES,
} from "@lichtblick/suite-base/panels/ThreeDeeRender/constants";
import { registerBeforeLayoutSwitchFlush } from "@lichtblick/suite-base/services/LayoutManager/layoutSaveCoordinator";
import { setCameraEditPending } from "@lichtblick/suite-base/services/LayoutManager/pendingCameraEdits";
import ThemeProvider from "@lichtblick/suite-base/theme/ThemeProvider";
import {
  declaredXgc2RobotFrame,
  discardXgc2DeferredView,
  getXgc2WorldCamera,
  parseXgc2LayoutScope,
  rememberXgc2WorldCamera,
  takeXgc2DeferredView,
} from "@lichtblick/suite-base/util/xgcManagedLayoutImport";

import type { IRenderer, ImageModeConfig, RendererConfig, RendererSubscription } from "./IRenderer";
import type { Path } from "./LayerErrors";
import { ObstacleSceneExtension } from "./ObstacleScene/ObstacleSceneExtension";
import type { PickedRenderable } from "./Picker";
import { SELECTED_ID_VARIABLE } from "./Renderable";
import { Renderer } from "./Renderer";
import { RendererContext, useRendererEvent, useRendererProperty } from "./RendererContext";
import { RendererOverlay } from "./RendererOverlay";
import { useStyles } from "./ThreeDeeRender.style";
import { CameraState, DEFAULT_CAMERA_STATE } from "./camera";
import {
  PublishRos1Datatypes,
  PublishRos2Datatypes,
  makePointMessage,
  makePoseEstimateMessage,
  makePoseMessage,
} from "./publish";
import type { LayerSettingsTransform } from "./renderables/FrameAxes";
import { PublishClickEventMap } from "./renderables/PublishClickTool";
import { DEFAULT_PUBLISH_SETTINGS } from "./renderables/PublishSettings";
import type { Urdfs } from "./renderables/Urdfs";
import { Shared3DPanelState, ThreeDeeRenderProps } from "./types";
import { robotViewpointCamera } from "./viewpointCamera";

const log = Logger.getLogger(__filename);

/**
 * A panel that renders a 3D scene. This is a thin wrapper around a `Renderer` instance.
 */
export function ThreeDeeRender(props: Readonly<ThreeDeeRenderProps>): React.JSX.Element {
  const {
    context,
    embeddedPanelId,
    interfaceMode,
    testOptions,
    customSceneExtensions,
    customCameraModels,
    enqueueSnackbarFromParent,
    logError,
  } = props;
  const { embedded, hostTheme } = useEmbeddedWorkspaceControls();
  const [restoreScope] = useState(() =>
    embedded && interfaceMode === "3d"
      ? parseXgc2LayoutScope(new URLSearchParams(window.location.search).get("xgc2LayoutScope"))
      : undefined,
  );
  const discardDeferredView = useCallback(() => {
    if (restoreScope && embeddedPanelId) {
      discardXgc2DeferredView(restoreScope, embeddedPanelId);
    }
  }, [restoreScope, embeddedPanelId]);
  const {
    initialState,
    saveState,
    unstable_fetchAsset: fetchAsset,
    unstable_setMessagePathDropConfig: setMessagePathDropConfig,
  } = context;
  const navigationElement = useRef<HTMLDivElement | ReactNull>(ReactNull);
  const analytics = useAnalytics();
  const { classes } = useStyles();

  // Load and save the persisted panel configuration
  const [config, setConfig] = useState<Immutable<RendererConfig>>(() => {
    const partialConfig = initialState as DeepPartial<RendererConfig> | undefined;

    // Initialize the camera from default settings overlaid with persisted settings
    const cameraState: CameraState = _.merge(
      _.cloneDeep(DEFAULT_CAMERA_STATE),
      partialConfig?.cameraState,
    );
    const publish = _.merge(_.cloneDeep(DEFAULT_PUBLISH_SETTINGS), partialConfig?.publish);

    const transforms = (partialConfig?.transforms ?? {}) as Record<
      string,
      Partial<LayerSettingsTransform>
    >;

    return {
      cameraState,
      // The host's robot-follow action keeps world orientation fixed, including restored layouts.
      followMode:
        embedded && interfaceMode === "3d" && partialConfig?.followMode !== "follow-none"
          ? "follow-position"
          : (partialConfig?.followMode ?? DEFAULT_FOLLOW_MODE),
      followTf: partialConfig?.followTf,
      // deep partial on config, makes the obstacleScene color tuple type
      // [(number | undefined)?, ...] which is incompatible with RendererConfig;
      // ObstacleScene re-parses namespace/color through sceneNamespace/sceneColorOverride
      scene: (partialConfig?.scene ?? {}) as RendererConfig["scene"],
      transforms,
      topics: partialConfig?.topics ?? {},
      layers: partialConfig?.layers ?? {},
      publish,
      // deep partial on config, makes gradient tuple type [string | undefined, string | undefined]
      // which is incompatible with `Partial<ColorModeSettings>`
      imageMode: (partialConfig?.imageMode ?? {}) as Partial<ImageModeConfig>,
    };
  });
  const configRef = useRef(config);
  const { cameraState } = config;
  // Original run-scoped overview only; live TF/camera tracking stays native.
  const [overviewCameraState] = useState(() => _.cloneDeep(config.cameraState) as CameraState);
  const backgroundColor =
    config.scene.backgroundColor ?? (embedded ? hostTheme?.backgroundColor : undefined);
  // Primitive rebuild key: the ObstacleScene extension reads the optional
  // overlay style once at renderer construction.
  const obstacleSceneColor = config.scene.obstacleScene?.color?.join(",");

  const [canvas, setCanvas] = useState<HTMLCanvasElement | ReactNull>(ReactNull);
  useEffect(() => {
    // Fence a delayed startup restore at interaction start, before the first changed frame.
    canvas?.addEventListener("pointerdown", discardDeferredView, { capture: true });
    canvas?.addEventListener("wheel", discardDeferredView, { capture: true });
    return () => {
      canvas?.removeEventListener("pointerdown", discardDeferredView, { capture: true });
      canvas?.removeEventListener("wheel", discardDeferredView, { capture: true });
    };
  }, [canvas, discardDeferredView]);
  const [paintedRenderer, setPaintedRenderer] = useState<IRenderer | undefined>();
  const [renderer, setRenderer] = useState<IRenderer | undefined>(undefined);
  const rendererRef = useRef<IRenderer | undefined>(undefined);
  const commandedCamera = useRef<{ renderer: IRenderer; target: CameraState }>();
  const rememberedWorld = useRef<CameraState>();
  const captureWorldAllowed = useRef(true);
  const liveCameraRef = useRef<CameraState | undefined>(undefined);
  const syncedCameraRef = useRef<CameraState | undefined>(undefined);
  const cameraMoveDirtyRef = useRef(false);
  const settledCommittedCameraRef = useRef<CameraState | undefined>(undefined);
  const workspaceStore = useContext(WorkspaceContext);

  // Save panel settings whenever they change
  const throttledSave = useDebouncedCallback(
    (newConfig: Immutable<RendererConfig>) => {
      saveState(newConfig);
    },
    100,
    { leading: false, trailing: true, maxWait: 1000 },
  );

  // Settle interactive 3D orbit/pan/zoom in RAM and commit at most ONE working-layout
  // checkpoint after input goes quiet (>= 1500 ms) or on hide/unmount/layout-switch.
  // No maxWait so continuous dragging emits zero React setConfig / layout deep-compares / Core PUTs.
  const commitCameraSnapshotNow = useCallback(
    (camera: CameraState) => {
      if (_.isEqual(configRef.current.cameraState, camera)) {
        return;
      }
      const nextConfig: Immutable<RendererConfig> = {
        ...configRef.current,
        cameraState: camera,
      };
      settledCommittedCameraRef.current = camera;
      configRef.current = nextConfig;
      setConfig(nextConfig);
      throttledSave.cancel();
      saveState(nextConfig);
    },
    [configRef, saveState, throttledSave],
  );
  const commitSettledCamera = useDebouncedCallback(
    (camera: CameraState) => {
      if (!cameraMoveDirtyRef.current) {
        return;
      }
      commitCameraSnapshotNow(camera);
      setCameraEditPending(cameraMoveDirtyRef, false);
    },
    1500,
    { leading: false, trailing: true },
  );
  const flushSettledCameraNow = useCallback(() => {
    commitSettledCamera.cancel();
    if (!cameraMoveDirtyRef.current || !liveCameraRef.current) {
      return;
    }
    const camera = liveCameraRef.current;
    commitCameraSnapshotNow(camera);
    setCameraEditPending(cameraMoveDirtyRef, false);
  }, [commitCameraSnapshotNow, commitSettledCamera]);
  useEffect(
    () =>
      registerBeforeLayoutSwitchFlush(() => {
        flushSettledCameraNow();
        throttledSave.flush();
      }),
    [flushSettledCameraNow, throttledSave],
  );
  const clearPendingCameraMove = useCallback(() => {
    commitSettledCamera.cancel();
    setCameraEditPending(cameraMoveDirtyRef, false);
    liveCameraRef.current = undefined;
  }, [commitSettledCamera]);
  const rememberWorld = useCallback(() => {
    const active = rendererRef.current;
    // A robot-local orbit must never overwrite global memory, even in follow-none mode.
    if (
      !captureWorldAllowed.current ||
      active?.config.followMode !== "follow-none" ||
      active.config.followTf !== "world"
    ) {
      return;
    }
    const camera = active.getCameraState();
    if (camera) {
      rememberedWorld.current = _.cloneDeep(camera);
      if (restoreScope && embeddedPanelId) {
        rememberXgc2WorldCamera(restoreScope, embeddedPanelId, camera);
      }
    }
  }, [restoreScope, embeddedPanelId]);

  const displayTemporaryError = useCallback(
    (errorString: string) => {
      if (enqueueSnackbarFromParent) {
        enqueueSnackbarFromParent(errorString, "error");
      }
    },
    [enqueueSnackbarFromParent],
  );

  useLayoutEffect(() => {
    const newRenderer = canvas
      ? new Renderer({
          canvas,
          config: configRef.current,
          interfaceMode,
          liveImageStream: context.dataSourceIsLive,
          fetchAsset,
          sceneExtensionConfig: _.merge(
            {},
            DEFAULT_SCENE_EXTENSION_CONFIG,
            customSceneExtensions ?? {},
          ),
          displayTemporaryError,
          testOptions,
          customCameraModels,
        })
      : undefined;
    setRenderer(newRenderer);
    rendererRef.current = newRenderer;
    return () => {
      rendererRef.current?.dispose();
      rendererRef.current = undefined;
    };
  }, [
    canvas,
    configRef,
    config.scene.transforms?.enablePreloading,
    config.scene.obstacleScene?.namespace,
    customSceneExtensions,
    customCameraModels,
    interfaceMode,
    context.dataSourceIsLive,
    fetchAsset,
    testOptions,
    displayTemporaryError,
  ]);

  // Apply obstacle scene style overrides in-place without destroying & recreating Renderer.
  useEffect(() => {
    const extension = renderer?.sceneExtensions.get(ObstacleSceneExtension.extensionId);
    if (extension instanceof ObstacleSceneExtension) {
      extension.updateAppearance(
        config.scene.obstacleScene?.color,
        config.scene.obstacleScene?.opacity,
      );
    }
  }, [renderer, obstacleSceneColor, config.scene.obstacleScene?.color, config.scene.obstacleScene?.opacity]);

  // Keep FrameAxes and settings tree builders informed about whether the settings sidebar is open.
  useEffect(() => {
    if (!renderer?.setSettingsConsumerState) {
      return;
    }
    if (!workspaceStore) {
      renderer.setSettingsConsumerState("active");
      return;
    }
    const sync = () => {
      renderer.setSettingsConsumerState?.(
        WorkspaceStoreSelectors.selectPanelSettingsOpen(workspaceStore.getState())
          ? "active"
          : "idle",
      );
    };
    sync();
    return workspaceStore.subscribe(sync);
  }, [renderer, workspaceStore]);

  useEffect(() => {
    renderer?.setCustomCameraModels(customCameraModels);
  }, [renderer, customCameraModels]);

  useEffect(() => {
    if (renderer) {
      renderer.setAnalytics(analytics);
    }
  }, [renderer, analytics]);

  useEffect(() => {
    setMessagePathDropConfig(
      renderer
        ? {
            getDropStatus: renderer.getDropStatus,
            handleDrop: renderer.handleDrop,
          }
        : undefined,
    );
  }, [setMessagePathDropConfig, renderer]);

  const [colorScheme, setColorScheme] = useState<"dark" | "light" | undefined>();
  const effectiveColorScheme = embedded ? hostTheme?.colorScheme : colorScheme;
  const [timezone, setTimezone] = useState<string | undefined>();
  const [topics, setTopics] = useState<ReadonlyArray<Topic> | undefined>();
  const [parameters, setParameters] = useState<
    Immutable<Map<string, ParameterValue>> | undefined
  >();
  const [sharedPanelState, setSharedPanelState] = useState<undefined | Shared3DPanelState>();
  const [allFrames, setAllFrames] = useState<readonly MessageEvent[] | undefined>(undefined);
  const [isLoadingTransforms, setIsLoadingTransforms] = useState<boolean>(false);
  const [loadedTransformCount, setLoadedTransformCount] = useState<number>(0);
  const [reloadPreloadTrigger, setReloadPreloadTrigger] = useState<number>(0);

  const renderRef = useRef({ needsRender: false });
  const currentTimeRef = useRef<Time | undefined>(undefined);
  const allFramesRef = useRef<readonly MessageEvent[] | undefined>(undefined);
  allFramesRef.current = allFrames;
  // Tracks any in-flight seek completion barrier so a superseding frame or unmount
  // releases the previous barrier immediately instead of stalling the pipeline.
  const pendingSeekCancelRef = useRef<(() => void) | undefined>(undefined);
  // Tracks the last currentFrame batch delivered to each renderer instance so
  // metadata-only onRender updates (theme, sharedPanelState, parameters) never replay
  // an already-ingested telemetry batch.
  const lastDeliveredFrameRef = useRef<{
    renderer: IRenderer | undefined;
    frame: readonly MessageEvent[] | undefined;
  }>({ renderer: undefined, frame: undefined });

  const schemaSubscriptions = useRendererProperty(
    "schemaSubscriptions",
    "schemaSubscriptionsChanged",
    () => new Map(),
    renderer,
  );
  const topicSubscriptions = useRendererProperty(
    "topicSubscriptions",
    "topicSubscriptionsChanged",
    () => new Map(),
    renderer,
  );

  // Config cameraState
  useEffect(() => {
    const listener = () => {
      if (renderer) {
        // Only actual manual OrbitControls movement emits cameraMove in 3D, including keys.
        discardDeferredView();
        commandedCamera.current = undefined;
        // A real global camera edit establishes a new rendered global pose. Programmatic
        // returns cannot rearm this flag: config changes before their first paint.
        captureWorldAllowed.current = true;
        rememberWorld();
        const newCameraState = renderer.getCameraState();
        if (!newCameraState) {
          return;
        }
        const snapshot: CameraState = {
          ...newCameraState,
          target: [...newCameraState.target],
          targetOffset: [...newCameraState.targetOffset],
        };
        syncedCameraRef.current = undefined;
        liveCameraRef.current = snapshot;
        setCameraEditPending(cameraMoveDirtyRef, true);
        // Keep renderer.config.cameraState live in RAM so handleResize(), 2D polar lock,
        // and settings edits never snap back to a stale pre-drag pose while persistence
        // waits for the settled checkpoint.
        renderer.config = {
          ...renderer.config,
          cameraState: snapshot,
        };
        // This needs to be before any state sync otherwise flickering will occur during
        // non-follow mode playback
        renderer.setCameraState(newCameraState);
        commitSettledCamera(snapshot);

        if (configRef.current.scene.syncCamera === true) {
          context.setSharedPanelState({
            cameraState: snapshot,
            followMode: configRef.current.followMode,
            followTf: renderer.followFrameId,
          });
        }
      }
    };
    renderer?.addListener("cameraMove", listener);
    return () => {
      renderer?.removeListener("cameraMove", listener);
      if (cameraMoveDirtyRef.current) {
        flushSettledCameraNow();
      }
    };
  }, [
    configRef,
    context,
    renderer,
    discardDeferredView,
    rememberWorld,
    commitSettledCamera,
    flushSettledCameraNow,
  ]);

  // Handle user changes in the settings sidebar
  const actionHandler = useCallback(
    (action: SettingsTreeAction) => {
      if (renderer) {
        const initialCameraState = renderer.getCameraState();
        renderer.settings.handleAction(action);
        const updatedCameraState = renderer.getCameraState();
        // Communicate camera changes from settings to the global state if syncing.
        if (!_.isEqual(updatedCameraState, initialCameraState)) {
          clearPendingCameraMove();
          if (config.scene.syncCamera === true) {
            context.setSharedPanelState({
              cameraState: updatedCameraState,
              followMode: config.followMode,
              followTf: renderer.followFrameId,
            });
          }
        }
      }
    },
    [clearPendingCameraMove, config.followMode, config.scene.syncCamera, context, renderer],
  );

  // Drawing and decoding require the canvas, host, and document to be visible.
  // A parked XGC2 embed hides the iframe in the host document; inside the
  // viewer the canvas still intersects, so the host message reports that park.
  // In an embedded host the same converged result also drives the parked-embed signal: while
  // every 3D canvas is hidden, the live player releases view subscriptions.
  // Standalone sessions never register: a scrolled-away 3D panel must not starve Plot and
  // other history consumers, so there drawing stops but messages keep flowing.
  //
  // The parked registration outlives renderer identity. Recreating the renderer (scene
  // settings, interface mode) must not dispose the canvas id: an empty registry is "not
  // parked", which would resume view subscriptions prematurely.
  const ioVisibleRef = useRef(true);
  const hostVisibleRef = useRef(true);
  const parkedReporterRef = useRef<ReturnType<typeof registerEmbeddedCanvasVisibility> | undefined>(
    undefined,
  );
  const parkedCanvasId = useId();
  const needsLiveSceneReset = useRef(false);
  const applyVisibility = useCallback(() => {
    const visible =
      ioVisibleRef.current && hostVisibleRef.current && document.visibilityState !== "hidden";
    const current = rendererRef.current;
    if (!visible && cameraMoveDirtyRef.current) {
      flushSettledCameraNow();
    }
    if (visible && current && needsLiveSceneReset.current) {
      // The live player released its subscriptions. A new cut must not reuse
      // old transforms or renderables for entities deleted during the park.
      current.clear({ clearTransforms: true, resetAllFramesCursor: true });
      needsLiveSceneReset.current = false;
    }
    current?.setCanvasVisibility(visible ? "visible" : "hidden");
    parkedReporterRef.current?.setVisible(visible);
  }, [flushSettledCameraNow]);
  useEffect(() => {
    // Live events update drawing in every mode. Only an embedded panel seeds
    // from a host message that arrived before this effect subscribed; standalone
    // keeps the default visible canvas and never registers a parked reporter.
    const unsubscribeHost = subscribeEmbeddedHostVisibility((visible) => {
      hostVisibleRef.current = visible;
      applyVisibility();
    });
    if (embedded) {
      const latched = lastEmbeddedHostVisibility();
      if (latched != undefined) {
        hostVisibleRef.current = latched;
      }
    }
    const convergedVisible =
      ioVisibleRef.current && hostVisibleRef.current && document.visibilityState !== "hidden";
    const unsubscribeLivePause = subscribeLiveViewPause(() => {
      needsLiveSceneReset.current = true;
    });
    const onDocumentVisibility = () => {
      applyVisibility();
    };
    document.addEventListener("visibilitychange", onDocumentVisibility);
    const parkedReporter = embedded
      ? registerEmbeddedCanvasVisibility(parkedCanvasId, convergedVisible ? "visible" : "hidden")
      : undefined;
    parkedReporterRef.current = parkedReporter;
    applyVisibility();
    return () => {
      unsubscribeHost();
      unsubscribeLivePause();
      document.removeEventListener("visibilitychange", onDocumentVisibility);
      parkedReporter?.dispose();
      if (parkedReporterRef.current === parkedReporter) {
        parkedReporterRef.current = undefined;
      }
    };
  }, [applyVisibility, embedded, parkedCanvasId]);
  useEffect(() => {
    if (!renderer) {
      return;
    }
    applyVisibility();
    if (!canvas || typeof IntersectionObserver === "undefined") {
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      const latest = entries[entries.length - 1];
      if (latest != undefined) {
        ioVisibleRef.current = latest.isIntersecting;
        applyVisibility();
      }
    });
    observer.observe(canvas);
    return () => {
      observer.disconnect();
    };
  }, [applyVisibility, canvas, renderer]);

  // Maintain the settings tree
  const [settingsTree, setSettingsTree] = useState<SettingsTreeNodes | undefined>(undefined);
  const updateSettingsTree = useCallback((curRenderer: IRenderer) => {
    setSettingsTree(curRenderer.settings.tree());
  }, []);
  useRendererEvent("settingsTreeChange", updateSettingsTree, renderer);

  // Save the panel configuration when it changes
  const updateConfig = useCallback(
    (curRenderer: IRenderer) => {
      let next = curRenderer.config;
      const previous = configRef.current;
      if (
        (cameraMoveDirtyRef.current && next.cameraState === liveCameraRef.current) ||
        next.cameraState === syncedCameraRef.current
      ) {
        // A topic or layer edit inherits the renderer's transient camera. Persist only the
        // authored edit; a pending local orbit keeps its own settle timer.
        next = { ...next, cameraState: previous.cameraState };
      } else {
        clearPendingCameraMove();
        syncedCameraRef.current = undefined;
      }
      if (_.isEqual(previous, next)) {
        return;
      }
      // A layout switch can flush in this event turn, before React renders the edit.
      configRef.current = next;
      setConfig(next);
      throttledSave(next);
    },
    [clearPendingCameraMove, throttledSave],
  );
  useRendererEvent("configChange", updateConfig, renderer);

  // Write to a global variable when the current selection changes
  const updateSelectedRenderable = useCallback(
    (selection: PickedRenderable | undefined) => {
      const id = selection?.renderable.idFromMessage();
      const customVariable = selection?.renderable.selectedIdVariable();
      if (customVariable) {
        context.setVariable(customVariable, id);
      }
      context.setVariable(SELECTED_ID_VARIABLE, id);
    },
    [context],
  );
  useRendererEvent("selectedRenderable", updateSelectedRenderable, renderer);

  // Clear preloaded buffer when action button is clicked
  const handleClearPreloadBuffer = useCallback(() => {
    setAllFrames([]);
    setLoadedTransformCount(0);
    setIsLoadingTransforms(false);
    // Trigger reload by incrementing the trigger
    setReloadPreloadTrigger((prev) => prev + 1);
  }, []);
  useRendererEvent("clearPreloadBuffer", handleClearPreloadBuffer, renderer);

  // Log LayerErrors to PanelLogs
  const handleLayerErrorUpdate = useCallback(
    (path: Path, _errorId: string, errorMessage: string) => {
      if (logError != undefined) {
        const pathString = path.join(" > ");
        const fullMessage = `[${pathString}] ${errorMessage}`;
        logError(fullMessage);
      }
    },
    [logError],
  );

  // Subscribe to LayerErrors events
  useEffect(() => {
    if (!renderer?.settings.errors) {
      return;
    }

    const errors = renderer.settings.errors;
    errors.on("update", handleLayerErrorUpdate);

    return () => {
      errors.off("update", handleLayerErrorUpdate);
    };
  }, [renderer, handleLayerErrorUpdate]);

  const [focusedSettingsPath, setFocusedSettingsPath] = useState<undefined | readonly string[]>();

  const onShowTopicSettings = useCallback((topic: string) => {
    setFocusedSettingsPath(["topics", topic]);
  }, []);

  // Rebuild the settings sidebar tree as needed
  useEffect(() => {
    context.updatePanelSettingsEditor({
      actionHandler,
      enableFilter: true,
      focusedPath: focusedSettingsPath,
      nodes: settingsTree ?? {},
    });
  }, [actionHandler, context, focusedSettingsPath, settingsTree]);

  // Update the renderer's reference to `config` when it changes. Note that this does *not*
  // automatically update the settings tree.
  useEffect(() => {
    if (renderer) {
      const preview = cameraMoveDirtyRef.current
        ? liveCameraRef.current
        : config.scene.syncCamera === true
          ? syncedCameraRef.current
          : undefined;
      renderer.config = preview ? { ...config, cameraState: preview } : config;
      renderRef.current.needsRender = true;
    }
  }, [config, renderer]);

  // Update the renderer's reference to `topics` when it changes
  useEffect(() => {
    if (renderer) {
      renderer.setTopics(topics);
      renderRef.current.needsRender = true;
    }
  }, [topics, renderer]);

  // Tell the renderer if we are connected to a ROS data source
  useEffect(() => {
    if (renderer) {
      renderer.ros = context.dataSourceProfile === "ros1" || context.dataSourceProfile === "ros2";
    }
  }, [context.dataSourceProfile, renderer]);

  useEffect(() => {
    // Keep initial normalization (including restored embedded follow settings).
    throttledSave(configRef.current);
  }, [throttledSave]);

  // Keep default panel title up to date with selected image topic in image mode
  useEffect(() => {
    if (interfaceMode === "image") {
      context.setDefaultPanelTitle(config.imageMode.imageTopic);
    }
  }, [interfaceMode, context, config.imageMode.imageTopic]);

  // Build a list of topics to subscribe to
  const [topicsToSubscribe, setTopicsToSubscribe] = useState<Subscription[] | undefined>(undefined);

  const prevFilteredTopics = useRef<Subscription[]>([]);

  // Only update when the list of topics to preload changes
  // Reduce amount of calls to useLayoutEffect below
  const transformTopicsToPreload = useMemo(() => {
    if (!topicsToSubscribe) {
      return [];
    }

    const filteredTopics = topicsToSubscribe.filter((sub) => sub.preload === true);

    // Manual comparison for better performance than lodash.isEqual
    const areTopicsEqual = (current: Subscription[], filtered: Subscription[]): boolean => {
      if (current.length !== filtered.length) {
        return false;
      }
      for (let i = 0; i < current.length; i++) {
        const currentSub = current[i];
        const filteredSub = filtered[i];
        if (!currentSub || !filteredSub) {
          continue;
        }
        if (currentSub.topic !== filteredSub.topic) {
          return false;
        }
        if (currentSub.convertTo !== filteredSub.convertTo) {
          return false;
        }
      }
      return true;
    };

    if (areTopicsEqual(prevFilteredTopics.current, filteredTopics)) {
      return prevFilteredTopics.current;
    }

    prevFilteredTopics.current = filteredTopics;
    return filteredTopics;
  }, [topicsToSubscribe]);

  // Subscribe to eligible and enabled topics for range messages
  useLayoutEffect(() => {
    const transformTopics = transformTopicsToPreload;
    const isPreloadingEnabled = config.scene.transforms?.enablePreloading === true;
    const maxMessages: number =
      config.scene.transforms?.maxPreloadMessages ?? MAX_TRANSFORM_MESSAGES;

    // Exit if preloading is disabled
    if (!isPreloadingEnabled || transformTopics.length === 0) {
      setAllFrames([]);
      setIsLoadingTransforms(false);
      setLoadedTransformCount(0);
      return;
    }

    setIsLoadingTransforms(true);
    setLoadedTransformCount(0);

    const messageBuffer: MessageEvent[] = [];
    const unsubscriptions: (() => void)[] = [];
    const subscriptionPromises: Promise<void>[] = [];

    // Use ref to avoid closure issues in async loop
    const lastUpdateTimeRef = { current: 0 };
    const UPDATE_DEBOUNCE_MS = 50; // Update UI every 50ms during loading

    const updateAllFrames = (options?: { isComplete?: boolean }) => {
      if (messageBuffer.length === 0) {
        setIsLoadingTransforms(false);
        return;
      }

      // Sort and trim messages
      messageBuffer.sort((a, b) => compare(a.receiveTime, b.receiveTime));
      const trimmedMessages =
        messageBuffer.length > maxMessages ? messageBuffer.slice(0, maxMessages) : messageBuffer;

      setAllFrames([...trimmedMessages]);
      setLoadedTransformCount(trimmedMessages.length);
      setIsLoadingTransforms(options?.isComplete !== true);
    };

    for (const topic of transformTopics) {
      const promise = new Promise<void>((resolve) => {
        const unsubscribe = context.unstable_subscribeMessageRange({
          topic: topic.topic,
          convertTo: topic.convertTo,
          onNewRangeIterator: async (batchIterator) => {
            for await (const batch of batchIterator) {
              if (batch.length > 0) {
                messageBuffer.push(...batch);

                // Progressive update: update UI periodically during loading
                const now = Date.now();
                if (now - lastUpdateTimeRef.current > UPDATE_DEBOUNCE_MS) {
                  updateAllFrames();
                  lastUpdateTimeRef.current = now;
                }
              }
            }
            resolve();
          },
        });
        unsubscriptions.push(unsubscribe);
      });
      subscriptionPromises.push(promise);
    }

    // Final update after all topics complete
    void Promise.all(subscriptionPromises).then(() => {
      updateAllFrames({ isComplete: true });
    });

    return () => {
      for (const unsubscribe of unsubscriptions) {
        unsubscribe();
      }
    };
    // in this case context is static, we're just using it to subscribe
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    config.scene.transforms?.enablePreloading,
    config.scene.obstacleScene?.namespace,
    config.scene.transforms?.maxPreloadMessages,
    transformTopicsToPreload,
    reloadPreloadTrigger,
  ]);

  // Establish a connection to the message pipeline with context.watch and context.onRender.
  // Live frames are delivered imperatively into the active Renderer so steady-state 60 Hz
  // telemetry triggers ZERO React re-renders while preserving seek-reset -> allFrames ->
  // currentFrame ordering and the async seek video-decode barrier.
  useLayoutEffect(() => {
    context.onRender = (renderState: Immutable<RenderState>, done) => {
      let invoke: (() => void) | undefined = done;
      const callOnce = () => {
        if (invoke) {
          invoke();
          invoke = undefined;
        }
      };

      try {
        // Release any prior superseded seek barrier before processing the new frame.
        if (pendingSeekCancelRef.current) {
          pendingSeekCancelRef.current();
          pendingSeekCancelRef.current = undefined;
        }

        if (renderState.currentTime) {
          currentTimeRef.current = renderState.currentTime;
        }

        // Infrequent metadata updates still flow through React (React bails via Object.is when unchanged).
        setColorScheme(renderState.colorScheme);
        if (renderState.appSettings) {
          const tz = renderState.appSettings.get(AppSetting.TIMEZONE);
          setTimezone(typeof tz === "string" ? tz : undefined);
        }
        setTopics(renderState.topics);
        setSharedPanelState(renderState.sharedPanelState as Shared3DPanelState);
        setParameters(renderState.parameters);

        const activeRenderer = rendererRef.current;
        if (!activeRenderer) {
          callOnce();
          return;
        }

        let frameNeedsRender = false;
        const effectiveTime = currentTimeRef.current;
        if (effectiveTime != undefined) {
          const newTimeNs = toNanoSec(effectiveTime);
          const oldTimeNs = activeRenderer.currentTime;
          activeRenderer.setCurrentTime(newTimeNs);
          if (renderState.didSeek === true) {
            activeRenderer.handleSeek(oldTimeNs, allFramesRef.current);
            frameNeedsRender = true;
          }
          if (allFramesRef.current != undefined) {
            if (activeRenderer.handleAllFramesMessages(allFramesRef.current)) {
              frameNeedsRender = true;
            }
          }
        }

        const currentFrame = renderState.currentFrame;
        const hasNewFrame =
          currentFrame != undefined &&
          (renderState.didSeek === true ||
            lastDeliveredFrameRef.current.renderer !== activeRenderer ||
            lastDeliveredFrameRef.current.frame !== currentFrame);
        if (hasNewFrame) {
          for (const message of currentFrame) {
            activeRenderer.addMessageEvent(message);
          }
          lastDeliveredFrameRef.current = {
            renderer: activeRenderer,
            frame: currentFrame,
          };
          frameNeedsRender = true;
        }

        if (renderState.didSeek === true) {
          // Drain subscription queues and start visible seek decodes (hidden seeks remain
          // decode-free inside Renderer.#frameHandler) BEFORE awaiting settleVideoDecodes().
          activeRenderer.animationFrame();
          pendingSeekCancelRef.current = callOnce;
          activeRenderer.settleVideoDecodes().then(callOnce, callOnce);
          return;
        }

        if (frameNeedsRender) {
          activeRenderer.queueThrottledAnimationFrame();
        }
        callOnce();
      } catch (error) {
        callOnce();
        throw error;
      }
    };

    context.watch("colorScheme");
    context.watch("currentFrame");
    context.watch("currentTime");
    context.watch("didSeek");
    context.watch("parameters");
    context.watch("sharedPanelState");
    context.watch("topics");
    context.watch("appSettings");
    context.subscribeAppSettings([AppSetting.TIMEZONE]);

    return () => {
      if (pendingSeekCancelRef.current) {
        pendingSeekCancelRef.current();
        pendingSeekCancelRef.current = undefined;
      }
    };
  }, [context, renderer]);

  useEffect(() => {
    if (!topics) {
      setTopicsToSubscribe(undefined);
      return;
    }

    const newSubscriptions: Subscription[] = [];

    const addSubscription = (
      topic: Topic,
      rendererSubscription: RendererSubscription,
      convertTo?: string,
    ) => {
      let shouldSubscribe = rendererSubscription.shouldSubscribe?.(topic.name);
      if (shouldSubscribe == undefined) {
        if (config.topics[topic.name]?.visible === true) {
          shouldSubscribe = true;
        } else if (config.imageMode.annotations?.[topic.name]?.visible === true) {
          shouldSubscribe = true;
        } else {
          shouldSubscribe = false;
        }
      }
      if (shouldSubscribe) {
        const topicSettings = config.topics[topic.name] as { decayTime?: number } | undefined;
        const hasDecay =
          typeof topicSettings?.decayTime === "number" && topicSettings.decayTime > 0;
        const isSynchronizedImage =
          interfaceMode === "image" && config.imageMode.synchronize === true;
        const sampling =
          rendererSubscription.preload === true || hasDecay || isSynchronizedImage
            ? undefined
            : { mode: "latest-per-render-tick" as const };
        newSubscriptions.push({
          topic: topic.name,
          preload: rendererSubscription.preload,
          convertTo,
          sampling,
        });
      }
    };

    for (const topic of topics) {
      for (const rendererSubscription of topicSubscriptions.get(topic.name) ?? []) {
        addSubscription(topic, rendererSubscription);
      }
      for (const rendererSubscription of schemaSubscriptions.get(topic.schemaName) ?? []) {
        addSubscription(topic, rendererSubscription);
      }
      for (const schemaName of topic.convertibleTo ?? []) {
        for (const rendererSubscription of schemaSubscriptions.get(schemaName) ?? []) {
          addSubscription(topic, rendererSubscription, schemaName);
        }
      }
    }

    // Sort the list to make comparisons stable
    newSubscriptions.sort((a, b) => a.topic.localeCompare(b.topic));
    setTopicsToSubscribe((prev) => (_.isEqual(prev, newSubscriptions) ? prev : newSubscriptions));
  }, [
    interfaceMode,
    topics,
    config.topics,
    // Need to update subscriptions when imagemode topics or synchronization change
    // shouldSubscribe and sampling values will be re-evaluated
    config.imageMode.calibrationTopic,
    config.imageMode.imageTopic,
    config.imageMode.synchronize,
    schemaSubscriptions,
    topicSubscriptions,
    config.imageMode.annotations,
    // Need to update subscriptions when layers change as URDF layers might subscribe to topics
    // shouldSubscribe values will be re-evaluated
    config.layers,
  ]);

  // Notify the extension context when our subscription list changes
  useEffect(() => {
    if (!topicsToSubscribe) {
      return;
    }
    log.debug(`Subscribing to [${topicsToSubscribe.map((t) => JSON.stringify(t)).join(", ")}]`);
    context.subscribe(topicsToSubscribe);
  }, [context, topicsToSubscribe]);

  // Keep the renderer parameters up to date
  useEffect(() => {
    if (renderer) {
      renderer.setParameters(parameters);
    }
  }, [parameters, renderer]);

  // Embedded waits for the host theme, then paints. Once that theme is applied, parking
  // only pauses drawing; it does not hide or unmount the canvas. Standalone stays visible.
  useLayoutEffect(() => {
    if (!renderer || !effectiveColorScheme) {
      return;
    }
    renderer.setColorScheme(effectiveColorScheme, backgroundColor);
    if (embedded) {
      // Show the themed base scene immediately; robot models and data arrive independently.
      renderer.animationFrame();
      setPaintedRenderer(renderer);
    } else {
      renderRef.current.needsRender = true;
    }
  }, [backgroundColor, effectiveColorScheme, embedded, renderer]);

  // Keep the passive repaint cap in sync with the config (layout load, scene reset)
  useEffect(() => {
    renderer?.setMaxFrameRate(config.scene.maxFrameRate);
  }, [config.scene.maxFrameRate, renderer]);

  // Handle asynchronously preloaded transform messages when allFrames updates
  useEffect(() => {
    if (!renderer || !currentTimeRef.current || !allFrames) {
      return;
    }
    renderer.setCurrentTime(toNanoSec(currentTimeRef.current));
    const newMessagesHandled = renderer.handleAllFramesMessages(allFrames);
    if (newMessagesHandled) {
      renderRef.current.needsRender = true;
    }
  }, [renderer, allFrames]);

  // Update the renderer when the authored camera changes
  useEffect(() => {
    if (settledCommittedCameraRef.current === cameraState) {
      settledCommittedCameraRef.current = undefined;
      return;
    }
    clearPendingCameraMove();
    // Settings update renderer.config before this effect runs. getCameraState()
    // reads projection from that config, so equality does not prove the actual
    // camera was initialized (especially on the first switch to orthographic).
    const commanded = commandedCamera.current;
    if (commanded && commanded.renderer === renderer && _.isEqual(commanded.target, cameraState)) {
      // This target was already applied synchronously. Reapplying cancels its native tween.
      commandedCamera.current = undefined;
    } else {
      renderer?.setCameraState(cameraState);
    }
    renderRef.current.needsRender = true;
  }, [cameraState, clearPendingCameraMove, renderer]);

  // Sync camera with shared state, if enabled. Keep peer synchronization live in RAM
  // without turning another panel's orbit into a layout authoring write.
  useEffect(() => {
    if (!renderer || sharedPanelState == undefined || config.scene.syncCamera !== true) {
      return;
    }

    if (sharedPanelState.followMode !== config.followMode) {
      renderer.setCameraSyncError(
        `Follow mode must be ${sharedPanelState.followMode} to sync camera.`,
      );
    } else if (sharedPanelState.followTf !== renderer.followFrameId) {
      renderer.setCameraSyncError(
        `Display frame must be ${sharedPanelState.followTf} to sync camera.`,
      );
    } else {
      const newCameraState = sharedPanelState.cameraState;
      syncedCameraRef.current = newCameraState;
      renderer.config = {
        ...renderer.config,
        cameraState: newCameraState,
      };
      renderer.setCameraState(newCameraState);
      renderRef.current.needsRender = true;
      renderer.setCameraSyncError(undefined);
    }
  }, [
    config.scene.syncCamera,
    config.followMode,
    renderer,
    renderer?.followFrameId,
    sharedPanelState,
  ]);

  // Render a new frame if requested by a config/prop-driven effect. Message-driven
  // frames schedule directly inside context.onRender without going through React.
  useEffect(() => {
    if (renderer && renderRef.current.needsRender) {
      renderer.queueThrottledAnimationFrame();
      renderRef.current.needsRender = false;
    }
  });

  // Create a useCallback wrapper for adding a new panel to the layout, used to open the
  // "Raw Messages" panel from the object inspector
  const addPanel = useCallback(
    (params: Parameters<LayoutActions["addPanel"]>[0]) => {
      context.layout.addPanel(params);
    },
    [context.layout],
  );

  const [measureActive, setMeasureActive] = useState(false);
  useEffect(() => {
    const onStart = () => {
      setMeasureActive(true);
    };
    const onEnd = () => {
      setMeasureActive(false);
    };
    renderer?.measurementTool.addEventListener("foxglove.measure-start", onStart);
    renderer?.measurementTool.addEventListener("foxglove.measure-end", onEnd);
    return () => {
      renderer?.measurementTool.removeEventListener("foxglove.measure-start", onStart);
      renderer?.measurementTool.removeEventListener("foxglove.measure-end", onEnd);
    };
  }, [renderer?.measurementTool]);

  const onClickMeasure = useCallback(() => {
    if (measureActive) {
      renderer?.measurementTool.stopMeasuring();
    } else {
      renderer?.measurementTool.startMeasuring();
      renderer?.publishClickTool.stop();
    }
  }, [measureActive, renderer]);

  const [publishActive, setPublishActive] = useState(false);
  useEffect(() => {
    if (renderer?.publishClickTool.publishClickType !== config.publish.type) {
      renderer?.publishClickTool.setPublishClickType(config.publish.type);
      // stop if we changed types while a publish action was already in progress
      renderer?.publishClickTool.stop();
    }
  }, [config.publish.type, renderer]);

  const publishTopics = useMemo(() => {
    return {
      goal: config.publish.poseTopic,
      point: config.publish.pointTopic,
      pose: config.publish.poseEstimateTopic,
    };
  }, [config.publish.poseTopic, config.publish.pointTopic, config.publish.poseEstimateTopic]);

  useEffect(() => {
    const datatypes =
      context.dataSourceProfile === "ros2" ? PublishRos2Datatypes : PublishRos1Datatypes;
    context.advertise?.(publishTopics.goal, "geometry_msgs/PoseStamped", {
      datatypes,
    });
    context.advertise?.(publishTopics.point, "geometry_msgs/PointStamped", {
      datatypes,
    });
    context.advertise?.(publishTopics.pose, "geometry_msgs/PoseWithCovarianceStamped", {
      datatypes,
    });

    return () => {
      context.unadvertise?.(publishTopics.goal);
      context.unadvertise?.(publishTopics.point);
      context.unadvertise?.(publishTopics.pose);
    };
  }, [publishTopics, context, context.dataSourceProfile]);

  const latestPublishConfig = useLatest(config.publish);

  useEffect(() => {
    const onStart = () => {
      setPublishActive(true);
    };
    const onSubmit = (event: PublishClickEventMap["foxglove.publish-submit"]) => {
      const frameId = event.frameId;
      if (frameId == undefined) {
        log.warn("Unable to publish, renderFrameId is not set");
        return;
      }
      if (!context.publish) {
        log.error("Data source does not support publishing");
        return;
      }
      if (context.dataSourceProfile !== "ros1" && context.dataSourceProfile !== "ros2") {
        log.warn("Publishing is only supported in ros1 and ros2");
        return;
      }

      try {
        switch (event.publishClickType) {
          case "point": {
            const message = makePointMessage(event.point, frameId);
            context.publish(publishTopics.point, message);
            break;
          }
          case "pose": {
            const message = makePoseMessage(event.pose, frameId);
            context.publish(publishTopics.goal, message);
            break;
          }
          case "pose_estimate": {
            const message = makePoseEstimateMessage(
              event.pose,
              frameId,
              latestPublishConfig.current.poseEstimateXDeviation,
              latestPublishConfig.current.poseEstimateYDeviation,
              latestPublishConfig.current.poseEstimateThetaDeviation,
            );
            context.publish(publishTopics.pose, message);
            break;
          }
        }
      } catch (error) {
        const topic =
          event.publishClickType === "point"
            ? publishTopics.point
            : event.publishClickType === "pose"
              ? publishTopics.goal
              : publishTopics.pose;
        const reason = error instanceof Error ? error.message : String(error);
        const message = `Failed to publish ${event.publishClickType} to ${topic} in ${frameId}: ${reason}`;
        displayTemporaryError(message);
        logError?.(message, error instanceof Error ? error : undefined);
        log.error(message, error);
      }
    };
    const onEnd = () => {
      setPublishActive(false);
    };
    renderer?.publishClickTool.addEventListener("foxglove.publish-start", onStart);
    renderer?.publishClickTool.addEventListener("foxglove.publish-submit", onSubmit);
    renderer?.publishClickTool.addEventListener("foxglove.publish-end", onEnd);
    return () => {
      renderer?.publishClickTool.removeEventListener("foxglove.publish-start", onStart);
      renderer?.publishClickTool.removeEventListener("foxglove.publish-submit", onSubmit);
      renderer?.publishClickTool.removeEventListener("foxglove.publish-end", onEnd);
    };
  }, [
    context,
    displayTemporaryError,
    latestPublishConfig,
    logError,
    publishTopics,
    renderer?.publishClickTool,
  ]);

  const onClickPublish = useCallback(() => {
    if (publishActive) {
      renderer?.publishClickTool.stop();
    } else {
      renderer?.publishClickTool.start();
      renderer?.measurementTool.stopMeasuring();
    }
  }, [publishActive, renderer]);

  const onFollowRobot = useCallback(
    (frameId: string, followMode: "follow-position" | "follow-pose" = "follow-position") => {
      rememberWorld();
      captureWorldAllowed.current = false;
      discardDeferredView();
      actionHandler({
        action: "update",
        payload: { input: "select", path: ["general", "followTf"], value: frameId },
      });
      actionHandler({
        action: "update",
        payload: { input: "select", path: ["general", "followMode"], value: followMode },
      });
    },
    [actionHandler, rememberWorld, discardDeferredView],
  );

  const onOverview = useCallback(() => {
    if (!renderer) {
      return;
    }
    rememberWorld();
    discardDeferredView();
    const savedWorld =
      restoreScope && embeddedPanelId
        ? getXgc2WorldCamera(restoreScope, embeddedPanelId)
        : rememberedWorld.current;
    const overview = {
      ..._.cloneDeep(savedWorld ?? overviewCameraState),
      perspective: renderer.config.cameraState.perspective,
    } as CameraState;
    captureWorldAllowed.current = false;
    clearPendingCameraMove();
    actionHandler({
      action: "update",
      payload: { input: "select", path: ["general", "followMode"], value: "follow-none" },
    });
    actionHandler({
      action: "update",
      payload: {
        input: "select",
        path: ["general", "followTf"],
        value: "world",
      },
    });
    renderer.updateConfig((draft) => {
      draft.cameraState = _.cloneDeep(overview);
    });
    renderer.setFollowFrameId("world");
    renderer.setCameraState(overview);
  }, [
    actionHandler,
    clearPendingCameraMove,
    overviewCameraState,
    renderer,
    rememberWorld,
    discardDeferredView,
    restoreScope,
    embeddedPanelId,
  ]);

  const onViewpoint = useCallback(
    (id: string, transition: "smooth" | "instant") => {
      if (!renderer || !embeddedPanelId) {
        return;
      }
      let target: CameraState;
      let followMode: RendererConfig["followMode"];
      let followTf: string;
      if (id === "restore") {
        const saved = restoreScope
          ? takeXgc2DeferredView(restoreScope, embeddedPanelId)
          : undefined;
        if (
          !saved ||
          (saved.followTf != undefined &&
            saved.followTf !== "world" &&
            !declaredXgc2RobotFrame(renderer.config, saved.followTf))
        ) {
          return;
        }
        target = _.merge(_.cloneDeep(DEFAULT_CAMERA_STATE), saved.cameraState);
        followMode = saved.followMode;
        followTf = saved.followTf ?? "world";
      } else {
        if (id !== "world" && !declaredXgc2RobotFrame(renderer.config, id)) {
          return;
        }
        discardDeferredView();
        if (id === "world") {
          rememberWorld();
          const saved = restoreScope
            ? getXgc2WorldCamera(restoreScope, embeddedPanelId)
            : rememberedWorld.current;
          target = {
            ..._.cloneDeep(saved ?? overviewCameraState),
            perspective: renderer.config.cameraState.perspective,
          } as CameraState;
          followMode = "follow-none";
          followTf = "world";
        } else {
          // A WORLD return may not have painted yet. Keep its selected orbit as the next robot's
          // baseline instead of reading the preceding robot or an intermediate transition pose.
          const orbit =
            renderer.config.followTf === "world" &&
            renderer.config.followMode === "follow-none" &&
            !captureWorldAllowed.current
              ? renderer.config.cameraState
              : (renderer.getCameraState() ?? renderer.config.cameraState);
          target = robotViewpointCamera(orbit);
          followMode = "follow-position";
          followTf = id;
        }
      }
      // Capture while the old frame/config is still active. The renderer snapshots painted WORLD
      // pose for interpolation independently of this per-view orbit memory.
      if (followTf !== "world") {
        rememberWorld();
      }
      captureWorldAllowed.current = false;
      clearPendingCameraMove();
      commandedCamera.current = { renderer, target };
      renderer.updateConfig((draft) => {
        draft.followTf = followTf;
        draft.followMode = followMode;
        draft.cameraState = _.cloneDeep(target);
      });
      if (transition === "smooth") {
        renderer.transitionCameraState(target, { durationMs: 500 });
      } else {
        renderer.setFollowFrameId(followTf);
        renderer.setCameraState(target);
      }
    },
    [
      renderer,
      embeddedPanelId,
      restoreScope,
      discardDeferredView,
      rememberWorld,
      clearPendingCameraMove,
      overviewCameraState,
    ],
  );

  const onGoal = useCallback(() => {
    if (!renderer) {
      return;
    }
    if (publishActive && renderer.publishClickTool.publishClickType === "pose") {
      renderer.publishClickTool.stop();
      return;
    }
    renderer.measurementTool.stopMeasuring();
    renderer.publishClickTool.setPublishClickType("pose");
    // Goal coordinates belong to the world; selecting them must not move the camera.
    renderer.publishClickTool.start(renderer.fixedFrameId);
  }, [publishActive, renderer]);

  const onTogglePerspective = useCallback(() => {
    const currentState = renderer?.getCameraState()?.perspective ?? config.cameraState.perspective;
    actionHandler({
      action: "update",
      payload: {
        input: "boolean",
        path: ["cameraState", "perspective"],
        value: !currentState,
      },
    });
  }, [actionHandler, config.cameraState.perspective, renderer]);

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key === "3" && !(event.metaKey || event.ctrlKey)) {
        onTogglePerspective();
        event.stopPropagation();
        event.preventDefault();
      }
    },
    [onTogglePerspective],
  );

  // The 3d panel only supports publishing to ros1 and ros2 data sources
  const isRosDataSource =
    context.dataSourceProfile === "ros1" || context.dataSourceProfile === "ros2";
  const canPublish = context.publish != undefined && isRosDataSource;

  const navigationAvailable =
    interfaceMode === "3d" && embeddedPanelId != undefined && renderer != undefined;
  const goalAvailable = canPublish && renderer?.fixedFrameId != undefined;
  useEffect(() => {
    if (!embeddedPanelId || interfaceMode !== "3d" || window.parent === window) {
      return;
    }
    publishNavigationState({
      channel: XGC2_EMBED_CHANNEL,
      version: XGC2_EMBED_VERSION,
      sender: "lichtblick",
      type: "navigation-state",
      panelId: embeddedPanelId,
      available: navigationAvailable,
      perspective: config.cameraState.perspective,
      canGoal: goalAvailable,
      goalActive: publishActive && renderer?.publishClickTool.publishClickType === "pose",
      followFrameId: config.followMode === "follow-none" ? undefined : config.followTf,
    });
  }, [
    embeddedPanelId,
    interfaceMode,
    navigationAvailable,
    goalAvailable,
    publishActive,
    renderer,
    config.followMode,
    config.followTf,
    config.cameraState.perspective,
  ]);
  useEffect(() => {
    if (!embeddedPanelId || interfaceMode !== "3d" || window.parent === window) {
      return;
    }
    return () => {
      // createSyncRoot can retire this root after its same-panel replacement has mounted.
      // The existing native route identifies that connected replacement; do not withdraw it.
      const current = document.querySelectorAll(`[${EMBEDDED_3D_PANEL_ATTRIBUTE}]`);
      if (
        Array.from(current).some(
          (element) => element.getAttribute(EMBEDDED_3D_PANEL_ATTRIBUTE) === embeddedPanelId,
        )
      ) {
        return;
      }
      publishNavigationState({
        channel: XGC2_EMBED_CHANNEL,
        version: XGC2_EMBED_VERSION,
        sender: "lichtblick",
        type: "navigation-state",
        panelId: embeddedPanelId,
        available: false,
        perspective: config.cameraState.perspective,
        canGoal: false,
        goalActive: false,
        followFrameId: undefined,
      });
    };
  }, [embeddedPanelId, interfaceMode, config.cameraState.perspective]);
  useEffect(() => {
    const element = navigationElement.current;
    if (!element || !navigationAvailable) {
      return;
    }
    const handleNavigation = (event: Event) => {
      const command = (event as CustomEvent<EmbeddedNavigationCommand>).detail;
      if (command.panelId !== embeddedPanelId) {
        return;
      }
      switch (command.action) {
        case "goal":
          if (goalAvailable) {
            onGoal();
          }
          break;
        case "perspective":
          onTogglePerspective();
          break;
        case "overview":
          onOverview();
          break;
        case "viewpoint":
          onViewpoint(command.id, command.transition);
          break;
        case "follow":
          onFollowRobot(command.frameId);
          break;
        case "follow-pose":
          onFollowRobot(command.frameId, "follow-pose");
          break;
        case "robot-frames": {
          // Read existing robot roots once, only when the host opens Follow.
          const urdfs = renderer.sceneExtensions.get("foxglove.Urdfs") as Urdfs | undefined;
          window.parent.postMessage(
            {
              channel: XGC2_EMBED_CHANNEL,
              version: XGC2_EMBED_VERSION,
              sender: "lichtblick",
              type: "robot-frames",
              panelId: embeddedPanelId,
              frames: urdfs?.robotFollowFrames() ?? [],
            },
            embeddedParentOrigin(),
          );
          break;
        }
      }
    };
    element.addEventListener(EMBEDDED_NAVIGATION_EVENT, handleNavigation);
    return () => {
      element.removeEventListener(EMBEDDED_NAVIGATION_EVENT, handleNavigation);
    };
  }, [
    embeddedPanelId,
    navigationAvailable,
    goalAvailable,
    onGoal,
    onFollowRobot,
    onOverview,
    onViewpoint,
    onTogglePerspective,
    renderer,
  ]);

  return (
    <ThemeProvider isDark={effectiveColorScheme === "dark"}>
      <div
        ref={navigationElement}
        style={PANEL_STYLE}
        onKeyDown={onKeyDown}
        {...(interfaceMode === "3d" && embeddedPanelId
          ? { [EMBEDDED_3D_PANEL_ATTRIBUTE]: embeddedPanelId }
          : {})}
      >
        <canvas
          ref={setCanvas}
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            visibility:
              !embedded || (renderer != undefined && paintedRenderer === renderer)
                ? "visible"
                : "hidden",
            ...((measureActive || publishActive) && { cursor: "crosshair" }),
          }}
        />
        {isLoadingTransforms && config.scene.enableStats === true && (
          <div className={classes.loadingTransforms}>
            Loading transforms: {loadedTransformCount.toLocaleString()}{" "}
            {loadedTransformCount >=
            (config.scene.transforms?.maxPreloadMessages ?? MAX_TRANSFORM_MESSAGES)
              ? `(max ${(config.scene.transforms?.maxPreloadMessages ?? MAX_TRANSFORM_MESSAGES).toLocaleString()})`
              : "messages"}
          </div>
        )}
        <RendererContext.Provider value={renderer}>
          <RendererOverlay
            interfaceMode={interfaceMode}
            canvas={canvas}
            addPanel={addPanel}
            enableStats={config.scene.enableStats ?? false}
            perspective={config.cameraState.perspective}
            onTogglePerspective={onTogglePerspective}
            onFollowRobot={onFollowRobot}
            onOverview={onOverview}
            onGoal={onGoal}
            followFrameId={config.followMode === "follow-none" ? undefined : config.followTf}
            measureActive={measureActive}
            onClickMeasure={onClickMeasure}
            canPublish={canPublish}
            sceneIsLive={context.dataSourceIsLive && isRosDataSource}
            publishActive={publishActive}
            onClickPublish={onClickPublish}
            onShowTopicSettings={onShowTopicSettings}
            publishClickType={renderer?.publishClickTool.publishClickType ?? "point"}
            onChangePublishClickType={(type) => {
              renderer?.publishClickTool.setPublishClickType(type);
              renderer?.publishClickTool.start();
            }}
            timezone={timezone}
          />
        </RendererContext.Provider>
      </div>
    </ThemeProvider>
  );
}
