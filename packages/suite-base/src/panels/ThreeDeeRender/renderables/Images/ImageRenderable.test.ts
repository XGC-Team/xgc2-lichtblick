/** @jest-environment jsdom */

// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

import * as THREE from "three";

import { PinholeCameraModel } from "@lichtblick/den/image";
import { H264, H265SliceType, VideoPlayer } from "@lichtblick/den/video";
import { IRenderer } from "@lichtblick/suite-base/panels/ThreeDeeRender/IRenderer";
import H265FrameBuilder from "@lichtblick/suite-base/testing/builders/H265FrameBuilder";
import { BasicBuilder } from "@lichtblick/test-builders";

import {
  ImageRenderable,
  IMAGE_RENDERABLE_DEFAULT_SETTINGS,
  ImageUserData,
} from "./ImageRenderable";
import { CompressedVideo } from "./ImageTypes";
import { MediaSourceVideoPlayer } from "./MediaSourceVideoPlayer";

const mockAdd = jest.fn();
const mockAddToTopic = jest.fn();
const mockRemove = jest.fn();
const mockRemoveFromTopic = jest.fn();

// Mocked dependencies
const mockRenderer: IRenderer = {
  queueAnimationFrame: jest.fn(),
  normalizeFrameId: jest.fn((id) => id),
  settings: {
    errors: {
      add: mockAdd,
      addToTopic: mockAddToTopic,
      remove: mockRemove,
      removeFromTopic: mockRemoveFromTopic,
    },
  },
} as unknown as IRenderer;

const mockUserData: ImageUserData = {
  topic: BasicBuilder.string(),
  settings: { ...IMAGE_RENDERABLE_DEFAULT_SETTINGS },
  firstMessageTime: BigInt(0),
  cameraInfo: undefined,
  cameraModel: undefined,
  image: undefined,
  texture: undefined,
  material: undefined,
  geometry: undefined,
  mesh: undefined,
  frameId: "frame",
  messageTime: 0n,
  receiveTime: 0n,
  pose: { position: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
  settingsPath: [],
};

// Simplest image format test case
const sampleImage = {
  format: "jpeg",
  data: new Uint8Array([1, 2, 3]), // fake data
  header: { frame_id: "camera", stamp: { sec: 0, nsec: 1 } },
};

const h265Keyframe = H265FrameBuilder.keyframeWithParameterSets();
const h265DeltaFrame = H265FrameBuilder.deltaFrame();
const h265BFrame = H265FrameBuilder.deltaFrameWithPps(H265SliceType.B);

function createH265Frame(data: Uint8Array, timestamp = { sec: 0, nsec: 1 }) {
  return H265FrameBuilder.frame({ data, frame_id: "camera", timestamp });
}

function createDecodedVideoFrame(timestamp = 0): VideoFrame {
  return {
    timestamp,
    codedWidth: 640,
    codedHeight: 480,
    close: jest.fn(),
    clone: jest.fn().mockImplementation(function (this: VideoFrame) {
      return this;
    }),
  } as unknown as VideoFrame;
}

async function decodeAndSettle(
  renderable: ImageRenderable,
  data: Uint8Array,
  timestamp?: { sec: number; nsec: number },
): Promise<void> {
  renderable.setImage(createH265Frame(data, timestamp));
  renderable.flushPendingDecodes();
  await renderable.settleVideoDecodes();
}

describe("ImageRenderable", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });
  it("should instantiate and set settings", () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    expect(renderable).toBeInstanceOf(ImageRenderable);

    const newSettings = { ...IMAGE_RENDERABLE_DEFAULT_SETTINGS, distance: 2 };
    renderable.setSettings(newSettings);
    expect(renderable.userData.settings.distance).toBe(2);
  });

  it("should set and decode image", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    jest.spyOn(renderable, "update").mockImplementation(() => undefined);
    const originalCreateImageBitmap = self.createImageBitmap;
    const bitmap = Object.assign(new ImageBitmap(), { width: 100, height: 50 });
    self.createImageBitmap = jest.fn().mockResolvedValue(bitmap);
    try {
      renderable.setImage(sampleImage, 100);
      expect(renderable.userData.image).toBe(sampleImage);
      expect(renderable.getDecodedImage()).toBeUndefined();
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(renderable.getDecodedImage()).toBe(bitmap);
    } finally {
      self.createImageBitmap = originalCreateImageBitmap;
    }
  });

  it("should close the previous bitmap when replacing a same-size image", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    const firstBitmap = new ImageBitmap();
    const secondBitmap = new ImageBitmap();
    const firstClose = jest.spyOn(firstBitmap, "close");
    const decodeImage = jest
      .spyOn(
        renderable as unknown as {
          decodeImage: () => Promise<ImageBitmap | ImageData>;
        },
        "decodeImage",
      )
      .mockResolvedValueOnce(firstBitmap)
      .mockResolvedValueOnce(secondBitmap);

    await new Promise<void>((resolve) => {
      renderable.setImage(sampleImage, undefined, resolve);
    });
    await new Promise<void>((resolve) => {
      renderable.setImage(sampleImage, undefined, resolve);
    });

    expect(decodeImage).toHaveBeenCalledTimes(2);
    expect(firstClose).toHaveBeenCalledTimes(1);
    expect(renderable.userData.texture?.image).toBe(secondBitmap);
  });

  it("should close a stale out-of-order decode result", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    const staleBitmap = new ImageBitmap();
    const latestBitmap = new ImageBitmap();
    const staleClose = jest.spyOn(staleBitmap, "close");
    let resolveStale!: (value: ImageBitmap) => void;
    let resolveLatest!: (value: ImageBitmap) => void;
    const staleResult = new Promise<ImageBitmap>((resolve) => {
      resolveStale = resolve;
    });
    const latestResult = new Promise<ImageBitmap>((resolve) => {
      resolveLatest = resolve;
    });
    jest
      .spyOn(
        renderable as unknown as {
          decodeImage: () => Promise<ImageBitmap | ImageData>;
        },
        "decodeImage",
      )
      .mockReturnValueOnce(staleResult)
      .mockReturnValueOnce(latestResult);

    renderable.setImage(sampleImage);
    const latestDecoded = new Promise<void>((resolve) => {
      renderable.setImage(sampleImage, undefined, resolve);
    });
    resolveLatest(latestBitmap);
    await latestDecoded;
    resolveStale(staleBitmap);
    await staleResult;
    await Promise.resolve();

    expect(staleClose).toHaveBeenCalledTimes(1);
    expect(renderable.getDecodedImage()).toBe(latestBitmap);
  });

  it("should dispose resources", () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    const bitmap = new ImageBitmap();
    const bitmapClose = jest.spyOn(bitmap, "close");
    renderable.userData.texture = new THREE.CanvasTexture(bitmap);
    renderable.userData.material = new THREE.ShaderMaterial();
    renderable.userData.geometry = new THREE.PlaneGeometry();
    const close = jest.fn();
    renderable.videoPlayer = {
      close,
    } as unknown as ImageRenderable["videoPlayer"];

    // @ts-expect-error isDisposed is protected, but ok to use on tests
    expect(renderable.isDisposed()).toBe(false);

    renderable.dispose();

    expect(close).toHaveBeenCalled();
    expect(bitmapClose).toHaveBeenCalledTimes(1);
    // @ts-expect-error isDisposed is protected, but ok to use on tests
    expect(renderable.isDisposed()).toBe(true);
  });

  it("should set a new brightness value", () => {
    const newBrightnessValue = BasicBuilder.number();
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });

    renderable.userData.texture = new THREE.Texture();
    renderable.userData.material = new THREE.ShaderMaterial();
    renderable.setSettings({ ...renderable.userData.settings, brightness: newBrightnessValue });
    renderable.userData.geometry = new THREE.PlaneGeometry();

    expect(renderable.userData.settings.brightness).toBe(newBrightnessValue);
  });

  it("should set a new contrast value", () => {
    const newContrastValue = BasicBuilder.number();
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });

    renderable.userData.texture = new THREE.Texture();
    renderable.userData.material = new THREE.ShaderMaterial();
    renderable.setSettings({ ...renderable.userData.settings, contrast: newContrastValue });
    renderable.userData.geometry = new THREE.PlaneGeometry();

    expect(renderable.userData.settings.contrast).toBe(newContrastValue);
  });

  it("should set camera model", () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    const model = new PinholeCameraModel({
      width: 100,
      height: 100,
      binning_x: 0,
      binning_y: 0,
      D: BasicBuilder.multiple(() => BasicBuilder.number({ min: 1 }), 8),
      distortion_model: "",
      K: [],
      P: BasicBuilder.multiple(() => BasicBuilder.number({ min: 1 }), 12),
      R: [],
      roi: {
        x_offset: 0,
        y_offset: 0,
        height: 0,
        width: 0,
        do_rectify: false,
      },
    });
    renderable.setCameraModel(model);
    expect(renderable.userData.cameraModel).toBe(model);
  });
});

describe("ImageRenderable error handling", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });
  it("should call renderer error methods on addError", () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, {
      ...mockUserData,
    });

    const mockErrorKey = BasicBuilder.string();
    const mockErrorMessage = BasicBuilder.string();

    // @ts-expect-error addError is protected, but ok to use on tests
    renderable.addError(mockErrorKey, mockErrorMessage);

    expect(mockAdd).toHaveBeenCalledWith(
      ["imageMode", "imageTopic"],
      mockErrorKey,
      mockErrorMessage,
    );
    expect(mockAddToTopic).toHaveBeenCalledWith(mockUserData.topic, mockErrorKey, mockErrorMessage);
  });

  it("should not call addError in case of renderable is disposed", () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, {
      ...mockUserData,
    });

    renderable.dispose();

    // @ts-expect-error addError is protected, but ok to use on tests
    renderable.addError(BasicBuilder.string(), BasicBuilder.string());

    expect(mockAdd).not.toHaveBeenCalled();
    expect(mockAddToTopic).not.toHaveBeenCalled();
  });

  it("should call renderer error methods on removeError", () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });

    // @ts-expect-error removeError is protected, but ok to use on tests
    renderable.removeError("decode");
    expect(mockRemove).toHaveBeenCalledWith(["imageMode", "imageTopic"], "decode");
    expect(mockRemoveFromTopic).toHaveBeenCalledWith(mockUserData.topic, "decode");
  });

  it("should initialize h265 decoding for a keyframe with VPS SPS PPS", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    jest.spyOn(renderable, "update").mockImplementation(() => undefined);
    const init = jest.fn().mockResolvedValue(undefined);
    const decodeFrames = jest.fn().mockResolvedValue({
      type: "target",
      frame: createDecodedVideoFrame(),
    });
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(false),
      init,
      decode: jest.fn(),
      decodeFrames,
      codedSize: jest.fn(),
      decoderConfig: jest.fn().mockReturnValue(undefined),
      resetForSeek: jest.fn(),
      lastImageBitmap: undefined,
      lastVideoFrame: undefined,
    } as unknown as ImageRenderable["videoPlayer"];

    const originalCreateImageBitmap = self.createImageBitmap;
    const createImageBitmapSpy = jest.fn().mockResolvedValue(new ImageBitmap());
    self.createImageBitmap = createImageBitmapSpy;

    await decodeAndSettle(renderable, h265Keyframe);

    expect(init).toHaveBeenCalledWith({ codec: "hvc1.1.6.L93.B0" });
    self.createImageBitmap = originalCreateImageBitmap;
  });

  it("should drop unrecognizable h265 bitstream while waiting for keyframe", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    jest.spyOn(renderable, "update").mockImplementation(() => undefined);
    const decode = jest.fn();
    const init = jest.fn();
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(false),
      init,
      decode,
      decodeFrames: jest.fn(),
      codedSize: jest.fn(),
      decoderConfig: jest.fn().mockReturnValue(undefined),
      resetForSeek: jest.fn(),
      lastImageBitmap: undefined,
      lastVideoFrame: undefined,
    } as unknown as ImageRenderable["videoPlayer"];

    const originalCreateImageBitmap = self.createImageBitmap;
    const emptyBitmap = new ImageBitmap();
    self.createImageBitmap = jest.fn().mockResolvedValue(emptyBitmap);

    await decodeAndSettle(renderable, new Uint8Array([0x01, 0x02, 0x03]));

    // Unrecognizable data is treated as a delta while waiting for a keyframe — silently skipped
    expect(decode).not.toHaveBeenCalled();
    expect(init).not.toHaveBeenCalled();
    self.createImageBitmap = originalCreateImageBitmap;
  });

  it("should wait silently for h265 frames without decoder config before init", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    const lastImageBitmap = new ImageBitmap();
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(false),
      init: jest.fn(),
      decode: jest.fn(),
      decodeFrames: jest.fn(),
      codedSize: jest.fn(),
      decoderConfig: jest.fn().mockReturnValue(undefined),
      resetForSeek: jest.fn(),
      lastImageBitmap,
      lastVideoFrame: undefined,
    } as unknown as ImageRenderable["videoPlayer"];

    const bitmap =
      // @ts-expect-error decodeImage is protected, but ok to use on tests
      await renderable.decodeImage(createH265Frame(h265DeltaFrame), 100);

    expect(bitmap).not.toBe(lastImageBitmap);
  });

  it("should wait silently on h265 delta frames before decoder init", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    jest.spyOn(renderable, "update").mockImplementation(() => undefined);
    const init = jest.fn().mockResolvedValue(undefined);
    const decode = jest.fn().mockResolvedValue(createDecodedVideoFrame());
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(false),
      init,
      decode,
      decodeFrames: jest.fn().mockResolvedValue({
        type: "target",
        frame: createDecodedVideoFrame(),
      }),
      codedSize: jest.fn(),
      lastImageBitmap: undefined,
      lastVideoFrame: undefined,
      decoderConfig: jest.fn().mockReturnValue(undefined),
      resetForSeek: jest.fn(),
    } as unknown as ImageRenderable["videoPlayer"];

    const originalCreateImageBitmap = self.createImageBitmap;
    self.createImageBitmap = jest.fn().mockResolvedValue(new ImageBitmap());

    // GIVEN — a delta frame arrives before the decoder is initialized
    await decodeAndSettle(renderable, h265DeltaFrame);

    // THEN — the delta is silently skipped (no decode, no init)
    expect(decode).not.toHaveBeenCalled();
    expect(init).not.toHaveBeenCalled();

    // WHEN — a keyframe arrives and initializes the decoder
    await decodeAndSettle(renderable, h265Keyframe);

    // THEN — the decoder initializes from the keyframe
    expect(init).toHaveBeenCalledTimes(1);

    self.createImageBitmap = originalCreateImageBitmap;
  });

  it("should reset the video player when timestamps go backwards", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    jest.spyOn(renderable, "update").mockImplementation(() => undefined);
    const resetForSeek = jest.fn();
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(false),
      init: jest.fn().mockResolvedValue(undefined),
      decode: jest.fn().mockResolvedValue(createDecodedVideoFrame()),
      decodeFrames: jest.fn().mockResolvedValue({
        type: "target",
        frame: createDecodedVideoFrame(),
      }),
      codedSize: jest.fn(),
      decoderConfig: jest.fn().mockReturnValue(undefined),
      resetForSeek,
      lastImageBitmap: undefined,
      lastVideoFrame: undefined,
    } as unknown as ImageRenderable["videoPlayer"];

    const originalCreateImageBitmap = self.createImageBitmap;
    self.createImageBitmap = jest.fn().mockResolvedValue(new ImageBitmap());

    // GIVEN — a frame has been decoded at t=2s
    await decodeAndSettle(renderable, h265Keyframe, { sec: 2, nsec: 0 });

    const resetCountAfterPrime = resetForSeek.mock.calls.length;

    // WHEN — a frame arrives at t=1s (significant backward jump)
    await decodeAndSettle(renderable, h265Keyframe, { sec: 1, nsec: 0 });

    // THEN — resetForSeek is called again for the backward timestamp
    expect(resetForSeek.mock.calls.length).toBeGreaterThan(resetCountAfterPrime);
    self.createImageBitmap = originalCreateImageBitmap;
  });

  it("should ignore small backward timestamp jitter for h265 frames", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    jest.spyOn(renderable, "update").mockImplementation(() => undefined);
    const resetForSeek = jest.fn();
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(false),
      init: jest.fn().mockResolvedValue(undefined),
      decode: jest.fn().mockResolvedValue(createDecodedVideoFrame()),
      decodeFrames: jest.fn().mockResolvedValue({
        type: "target",
        frame: createDecodedVideoFrame(),
      }),
      codedSize: jest.fn(),
      decoderConfig: jest.fn().mockReturnValue(undefined),
      resetForSeek,
      lastImageBitmap: undefined,
      lastVideoFrame: undefined,
    } as unknown as ImageRenderable["videoPlayer"];

    const originalCreateImageBitmap = self.createImageBitmap;
    self.createImageBitmap = jest.fn().mockResolvedValue(new ImageBitmap());

    // GIVEN — a frame has been decoded at t=2.010s
    await decodeAndSettle(renderable, h265Keyframe, { sec: 2, nsec: 10_000_000 });

    const resetCountAfterPrime = resetForSeek.mock.calls.length;

    // WHEN — a frame arrives at t=2.008s (only 2ms backward — within jitter threshold)
    await decodeAndSettle(renderable, h265Keyframe, { sec: 2, nsec: 8_000_000 });

    // THEN — no additional resetForSeek beyond what the prime triggered
    expect(resetForSeek.mock.calls).toHaveLength(resetCountAfterPrime);
    self.createImageBitmap = originalCreateImageBitmap;
  });

  it("should queue and serialize H.264 frames after a backward seek", async () => {
    // Regression guard for the post-seek "garbled image / black screen" symptom: when a backward
    // seek delivers a GOP for H.264, the keyframe must fully process — clearing
    // `#waitingForVideoKeyframe` — before subsequent P-frames evaluate that gate inside
    // decodeImage. Parallel `#startDecode` calls would race; the renderable must flip to the
    // queue + drain path so each `#startDecode` is awaited in order.
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    const decodeOrder: number[] = [];
    const decodeResolvers = new Map<number, () => void>();

    jest.spyOn(renderable, "update").mockImplementation(() => undefined);
    jest
      .spyOn(renderable as unknown as { decodeImage: jest.Mock }, "decodeImage")
      .mockImplementation(
        async (
          image: (typeof mockUserData)["image"] & { timestamp: { sec: number; nsec: number } },
        ) => {
          const timestampMicros = Number(
            (BigInt(image.timestamp.sec) * 1000000000n + BigInt(image.timestamp.nsec)) / 1000n,
          );
          decodeOrder.push(timestampMicros);
          await new Promise<void>((resolve) => {
            decodeResolvers.set(timestampMicros, resolve);
          });
          return {} as ImageData;
        },
      );

    // Establish a pre-seek baseline at t=5s so the next batch is unambiguously a backward jump.
    renderable.setImage({ ...createH265Frame(h265Keyframe, { sec: 5, nsec: 0 }), format: "h264" });
    renderable.flushPendingDecodes();
    await Promise.resolve();
    expect(decodeOrder).toEqual([5_000_000]);
    decodeResolvers.get(5_000_000)?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Seek backward to t=0 and deliver the GOP (keyframe + two P-frames) in one burst.
    renderable.setImage({ ...createH265Frame(h265Keyframe, { sec: 0, nsec: 0 }), format: "h264" });
    renderable.setImage({
      ...createH265Frame(h265DeltaFrame, { sec: 0, nsec: 16666666 }),
      format: "h264",
    });
    renderable.setImage({
      ...createH265Frame(h265DeltaFrame, { sec: 0, nsec: 33333333 }),
      format: "h264",
    });
    renderable.flushPendingDecodes();
    await Promise.resolve();

    // Only the keyframe has started decoding — drain awaits its completion before the P-frames.
    // If this asserts all three timestamps, the H.264 backward seek is back on the parallel path
    // and we've reintroduced the race that produces post-seek garbled output.
    expect(decodeOrder).toEqual([5_000_000, 0]);

    decodeResolvers.get(0)?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(decodeOrder).toEqual([5_000_000, 0, 16666]);

    decodeResolvers.get(16666)?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(decodeOrder).toEqual([5_000_000, 0, 16666, 33333]);

    decodeResolvers.get(33333)?.();
  });

  it("should decode every pending h265 frame in order", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    jest.spyOn(renderable, "update").mockImplementation(() => undefined);

    const decode = jest
      .fn<Promise<VideoFrame | undefined>, [Uint8Array, number, "key" | "delta"]>()
      .mockResolvedValueOnce(createDecodedVideoFrame(0))
      .mockResolvedValueOnce(createDecodedVideoFrame(16666))
      .mockResolvedValueOnce(createDecodedVideoFrame(33333));
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(true),
      init: jest.fn().mockResolvedValue(undefined),
      decode,
      codedSize: jest.fn(),
      decoderConfig: jest.fn().mockReturnValue({ codec: "hvc1.1.6.L93.B0" }),
      resetForSeek: jest.fn(),
      lastImageBitmap: undefined,
      lastVideoFrame: undefined,
    } as unknown as ImageRenderable["videoPlayer"];

    const originalCreateImageBitmap = self.createImageBitmap;
    const createImageBitmapSpy = jest.fn().mockResolvedValue(new ImageBitmap());
    self.createImageBitmap = createImageBitmapSpy;

    let releaseFirstDecode!: () => void;
    const firstDecodeBlocked = new Promise<void>((resolve) => {
      releaseFirstDecode = resolve;
    });
    let latestDecoded!: () => void;
    const latestDecodedPromise = new Promise<void>((resolve) => {
      latestDecoded = resolve;
    });

    jest
      .spyOn(renderable as unknown as { decodeImage: jest.Mock }, "decodeImage")
      .mockImplementation(async (image: CompressedVideo, resizeWidth?: number) => {
        if (image.timestamp.sec === 0 && image.timestamp.nsec === 0) {
          await firstDecodeBlocked;
        }
        return await (
          ImageRenderable.prototype as unknown as {
            decodeImage: (
              image: CompressedVideo,
              resizeWidth?: number,
            ) => Promise<ImageBitmap | ImageData>;
          }
        ).decodeImage.call(renderable, image, resizeWidth);
      });

    renderable.setImage(createH265Frame(h265Keyframe, { sec: 0, nsec: 0 }));
    renderable.setImage(createH265Frame(h265DeltaFrame, { sec: 0, nsec: 16666666 }));
    renderable.setImage(
      createH265Frame(h265DeltaFrame, { sec: 0, nsec: 33333333 }),
      undefined,
      () => {
        latestDecoded();
      },
    );
    renderable.flushPendingDecodes();
    await Promise.resolve();

    releaseFirstDecode();
    await latestDecodedPromise;

    expect(decode).toHaveBeenNthCalledWith(1, expect.any(Uint8Array), 0, "key");
    expect(decode).toHaveBeenNthCalledWith(2, expect.any(Uint8Array), 16666, "delta");
    expect(decode).toHaveBeenNthCalledWith(3, expect.any(Uint8Array), 33333, "delta");

    self.createImageBitmap = originalCreateImageBitmap;
  });

  it("should reset between an active decode and the retained recovery chain on overflow", async () => {
    jest.spyOn(performance, "now").mockReturnValue(0);
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    const update = jest.spyOn(renderable, "update").mockImplementation(() => undefined);
    const resetForSeek = jest.fn();
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(true),
      resetForSeek,
      lastImageBitmap: undefined,
      lastVideoFrame: undefined,
    } as unknown as ImageRenderable["videoPlayer"];

    const timestamp = (index: number) => ({
      sec: Math.floor(index / 1000),
      nsec: (index % 1000) * 1_000_000,
    });
    const timestampIndex = (image: CompressedVideo) =>
      image.timestamp.sec * 1000 + image.timestamp.nsec / 1_000_000;
    const decodeOrder: number[] = [];
    const resetCountsAtDecode: number[] = [];
    const staleBitmap = new ImageBitmap();
    const closeStaleBitmap = jest.spyOn(staleBitmap, "close");
    let releaseFirstDecode!: () => void;
    const firstDecodeBlocked = new Promise<void>((resolve) => {
      releaseFirstDecode = resolve;
    });
    let notifyFirstDecodeStarted!: () => void;
    const firstDecodeStarted = new Promise<void>((resolve) => {
      notifyFirstDecodeStarted = resolve;
    });

    jest
      .spyOn(renderable as unknown as { decodeImage: jest.Mock }, "decodeImage")
      .mockImplementation(async (image: CompressedVideo) => {
        const index = timestampIndex(image);
        decodeOrder.push(index);
        resetCountsAtDecode.push(resetForSeek.mock.calls.length);
        if (index === 0) {
          notifyFirstDecodeStarted();
          await firstDecodeBlocked;
          return staleBitmap;
        }
        return {} as ImageData;
      });

    const staleFrameDecoded = jest.fn();
    const recoveryFrameDecoded = jest.fn();
    const latestDeltaDecoded = jest.fn();
    renderable.setImage(createH265Frame(h265Keyframe, timestamp(0)), undefined, staleFrameDecoded);
    renderable.flushPendingDecodes();
    await firstDecodeStarted;
    const resetCountBeforePressure = resetForSeek.mock.calls.length;

    // Fill the pending queue behind the blocked frame, then add a complete recovery point and its
    // delta. The final delta crosses the hard frame cap, compacting the queue to that recovery GOP.
    for (let index = 1; index < 2000; index++) {
      renderable.setImage(createH265Frame(h265DeltaFrame, timestamp(index)));
    }
    renderable.setImage(
      createH265Frame(h265Keyframe, timestamp(2000)),
      undefined,
      recoveryFrameDecoded,
    );
    renderable.setImage(
      createH265Frame(h265DeltaFrame, timestamp(2001)),
      undefined,
      latestDeltaDecoded,
    );

    expect(renderable.getVideoBufferStats().pendingFrames).toBe(2);
    expect(resetForSeek).toHaveBeenCalledTimes(resetCountBeforePressure);

    releaseFirstDecode();
    await renderable.settleVideoDecodes();

    expect(decodeOrder).toEqual([0, 2000, 2001]);
    expect(resetCountsAtDecode).toEqual([
      resetCountBeforePressure,
      resetCountBeforePressure + 1,
      resetCountBeforePressure + 1,
    ]);
    expect(resetForSeek).toHaveBeenCalledTimes(resetCountBeforePressure + 1);
    expect(staleFrameDecoded).not.toHaveBeenCalled();
    expect(closeStaleBitmap).toHaveBeenCalledTimes(1);
    expect(recoveryFrameDecoded).toHaveBeenCalledTimes(1);
    expect(latestDeltaDecoded).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("should bound a long pending GOP by frame count and wait for complete recovery", () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    const timestamp = (index: number) => ({
      sec: Math.floor(index / 1000),
      nsec: (index % 1000) * 1_000_000,
    });

    renderable.setImage(createH265Frame(h265Keyframe, timestamp(0)));
    for (let index = 1; index <= 2000; index++) {
      renderable.setImage(createH265Frame(h265DeltaFrame, timestamp(index)));
    }

    // The 2001-frame GOP cannot fit the 2000-frame hard cap, so no mid-GOP suffix survives.
    expect(renderable.getVideoBufferStats()).toMatchObject({
      pendingBytes: 0,
      pendingFrames: 0,
    });

    renderable.setImage(createH265Frame(h265DeltaFrame, timestamp(2001)));
    expect(renderable.getVideoBufferStats().pendingFrames).toBe(0);

    renderable.setImage(createH265Frame(h265Keyframe, timestamp(2002)));
    expect(renderable.getVideoBufferStats()).toMatchObject({
      pendingBytes: h265Keyframe.byteLength,
      pendingFrames: 1,
    });
  });

  it("should skip duplicate pending h265 frame timestamps", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    jest.spyOn(renderable, "update").mockImplementation(() => undefined);

    const decode = jest
      .fn<Promise<VideoFrame | undefined>, [Uint8Array, number, "key" | "delta"]>()
      .mockResolvedValueOnce(createDecodedVideoFrame(0))
      .mockResolvedValueOnce(createDecodedVideoFrame(0))
      .mockResolvedValueOnce(createDecodedVideoFrame(16666));
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(true),
      init: jest.fn().mockResolvedValue(undefined),
      decode,
      codedSize: jest.fn(),
      decoderConfig: jest.fn().mockReturnValue({ codec: "hvc1.1.6.L93.B0" }),
      resetForSeek: jest.fn(),
      lastImageBitmap: undefined,
      lastVideoFrame: undefined,
    } as unknown as ImageRenderable["videoPlayer"];

    const originalCreateImageBitmap = self.createImageBitmap;
    self.createImageBitmap = jest.fn().mockResolvedValue(new ImageBitmap());

    // GIVEN — codec is primed so #waitingForVideoKeyframe is cleared
    await decodeAndSettle(renderable, h265Keyframe);

    let latestDecoded!: () => void;
    const latestDecodedPromise = new Promise<void>((resolve) => {
      latestDecoded = resolve;
    });

    // WHEN — duplicate timestamps are sent
    renderable.setImage(createH265Frame(h265Keyframe, { sec: 0, nsec: 0 }));
    renderable.setImage(createH265Frame(h265Keyframe, { sec: 0, nsec: 0 }));
    renderable.setImage(
      createH265Frame(h265DeltaFrame, { sec: 0, nsec: 16666666 }),
      undefined,
      () => {
        latestDecoded();
      },
    );
    renderable.flushPendingDecodes();
    await latestDecodedPromise;

    // THEN — only unique frames are decoded (prime + keyframe + delta, duplicate skipped)
    expect(decode).toHaveBeenCalledTimes(3);
    expect(decode).toHaveBeenNthCalledWith(2, expect.any(Uint8Array), 0, "key");
    expect(decode).toHaveBeenNthCalledWith(3, expect.any(Uint8Array), 16666, "delta");

    self.createImageBitmap = originalCreateImageBitmap;
  });

  it("should preserve the GOP when seek backfill delivers messages with a backward timestamp jump", async () => {
    // Regression: IterablePlayer's expandVideoSeekBackfill packs the keyframe + intervening
    // P-frames + the seek-target frame into a single emit. Renderer dispatches them
    // synchronously via setImage, so the GOP lands in #pendingVideoDecodeQueue back-to-back.
    // A previous version of #prepareIncomingVideoFrame wiped the queue when it saw the
    // keyframe's backward timestamp, dropping the P-frames the decoder needs. The fix moves
    // that wipe to enqueue time in setImage; this test guards the new flow.
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    jest.spyOn(renderable, "update").mockImplementation(() => undefined);

    const decode = jest
      .fn<Promise<VideoFrame | undefined>, [Uint8Array, number, "key" | "delta"]>()
      .mockImplementation(async (_data, timestampMicros) =>
        createDecodedVideoFrame(timestampMicros),
      );
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(true),
      init: jest.fn().mockResolvedValue(undefined),
      decode,
      codedSize: jest.fn(),
      decoderConfig: jest.fn().mockReturnValue({ codec: "hvc1.1.6.L93.B0" }),
      resetForSeek: jest.fn(),
      lastImageBitmap: undefined,
      lastVideoFrame: undefined,
    } as unknown as ImageRenderable["videoPlayer"];

    const originalCreateImageBitmap = self.createImageBitmap;
    self.createImageBitmap = jest.fn().mockResolvedValue(new ImageBitmap());

    // Prime #videoFirstMessageTime at T = 0 so the GOP timestamps stay positive, then advance
    // playback to T = 5s so the seek that follows is unambiguously backward.
    await new Promise<void>((resolve) => {
      renderable.setImage(createH265Frame(h265Keyframe, { sec: 0, nsec: 0 }), undefined, resolve);
      renderable.flushPendingDecodes();
    });
    await new Promise<void>((resolve) => {
      renderable.setImage(createH265Frame(h265DeltaFrame, { sec: 5, nsec: 0 }), undefined, resolve);
      renderable.flushPendingDecodes();
    });

    // Backward seek: the full GOP (K, P1, P2, target) arrives in one render tick. The four
    // setImage calls happen synchronously, mirroring Renderer.handleSubscriptionQueues
    // iterating the filtered queue.
    let lastDecoded!: () => void;
    const lastDecodedPromise = new Promise<void>((resolve) => {
      lastDecoded = resolve;
    });
    renderable.setImage(createH265Frame(h265Keyframe, { sec: 2, nsec: 0 }));
    renderable.setImage(createH265Frame(h265DeltaFrame, { sec: 2, nsec: 33_333_333 }));
    renderable.setImage(createH265Frame(h265DeltaFrame, { sec: 2, nsec: 66_666_666 }));
    renderable.setImage(
      createH265Frame(h265DeltaFrame, { sec: 2, nsec: 100_000_000 }),
      undefined,
      () => {
        lastDecoded();
      },
    );
    renderable.flushPendingDecodes();
    await lastDecodedPromise;

    // Two primers + the full four-frame GOP all reach the decoder.
    expect(decode).toHaveBeenCalledTimes(6);
    expect(decode).toHaveBeenNthCalledWith(3, expect.any(Uint8Array), 2_000_000, "key");
    expect(decode).toHaveBeenNthCalledWith(4, expect.any(Uint8Array), 2_033_333, "delta");
    expect(decode).toHaveBeenNthCalledWith(5, expect.any(Uint8Array), 2_066_666, "delta");
    expect(decode).toHaveBeenNthCalledWith(6, expect.any(Uint8Array), 2_100_000, "delta");

    self.createImageBitmap = originalCreateImageBitmap;
  });

  it("should reuse the last image bitmap when h265 decode times out", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    const lastImageBitmap = new ImageBitmap();
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(true),
      init: jest.fn().mockResolvedValue(undefined),
      decode: jest.fn().mockResolvedValue(undefined),
      codedSize: jest.fn(),
      decoderConfig: jest.fn().mockReturnValue({ codec: "hvc1.1.6.L93.B0" }),
      resetForSeek: jest.fn(),
      lastImageBitmap,
      lastVideoFrame: undefined,
    } as unknown as ImageRenderable["videoPlayer"];

    // Prime #codec so decodeImage enters the video path
    renderable.setImage(createH265Frame(h265Keyframe));

    // @ts-expect-error decodeImage is protected, but ok to use on tests
    const bitmap = await renderable.decodeImage(
      createH265Frame(h265Keyframe, { sec: 0, nsec: 0 }),
      100,
    );

    expect(bitmap).toBe(lastImageBitmap);
  });

  it("should reset the video player when a decode error is reported", () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    const resetForSeek = jest.fn();
    renderable.videoPlayer = {
      resetForSeek,
    } as unknown as ImageRenderable["videoPlayer"];

    // @ts-expect-error handleVideoPlayerError is protected, but ok to use on tests
    renderable.handleVideoPlayerError(new Error("Decoding error"));
    (console.error as jest.Mock).mockClear();

    expect(resetForSeek).toHaveBeenCalledTimes(1);
    expect(mockAdd).toHaveBeenCalledWith(
      ["imageMode", "imageTopic"],
      "CreateBitmap",
      "Error decoding video: Decoding error",
    );
  });

  it("should skip unsupported h265 B frames", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    const lastImageBitmap = new ImageBitmap();
    const decode = jest.fn();
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(true),
      init: jest.fn().mockResolvedValue(undefined),
      decode,
      codedSize: jest.fn(),
      decoderConfig: jest.fn().mockReturnValue({ codec: "hvc1.1.6.L93.B0" }),
      resetForSeek: jest.fn(),
      lastImageBitmap,
      lastVideoFrame: undefined,
    } as unknown as ImageRenderable["videoPlayer"];

    // Prime #codec so decodeImage enters the video path
    renderable.setImage(createH265Frame(h265Keyframe));

    // @ts-expect-error decodeImage is protected, but ok to use on tests
    const bitmap = await renderable.decodeImage(
      createH265Frame(h265BFrame, { sec: 0, nsec: 33333333 }),
      100,
    );

    expect(bitmap).toBe(lastImageBitmap);
    expect(decode).not.toHaveBeenCalled();
  });

  it("should fall back to an empty bitmap when an h265 B frame arrives without a prior bitmap", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(true),
      init: jest.fn().mockResolvedValue(undefined),
      decode: jest.fn(),
      codedSize: jest.fn(),
      decoderConfig: jest.fn().mockReturnValue({ codec: "hvc1.1.6.L93.B0" }),
      resetForSeek: jest.fn(),
      lastImageBitmap: undefined,
      lastVideoFrame: undefined,
    } as unknown as ImageRenderable["videoPlayer"];

    const originalCreateImageBitmap = self.createImageBitmap;
    const fallbackBitmap = new ImageBitmap();
    self.createImageBitmap = jest.fn().mockResolvedValue(fallbackBitmap);

    // @ts-expect-error decodeImage is protected, but ok to use on tests
    const bitmap = await renderable.decodeImage(
      createH265Frame(h265BFrame, { sec: 0, nsec: 33333333 }),
      100,
    );

    expect(bitmap).toBe(fallbackBitmap);
    self.createImageBitmap = originalCreateImageBitmap;
  });

  it("should throw when WebCodecs VideoDecoder is not supported by the browser", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });

    // Prime #codec so decodeImage enters the video path (videoPlayer stays undefined)
    renderable.setImage(createH265Frame(h265Keyframe));

    jest.spyOn(VideoPlayer, "IsSupported").mockReturnValue(false);

    await expect(
      // @ts-expect-error decodeImage is protected, but ok to use on tests
      renderable.decodeImage(createH265Frame(h265Keyframe, { sec: 0, nsec: 0 }), 100),
    ).rejects.toThrow("WebCodecs VideoDecoder is not available in this browser");
  });

  it("should decode continuous h265 frames one-by-one after the nearest keyframe", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    const decode = jest
      .fn<Promise<VideoFrame | undefined>, [Uint8Array, number, "key" | "delta"]>()
      .mockResolvedValueOnce(createDecodedVideoFrame(0))
      .mockResolvedValueOnce(createDecodedVideoFrame(16666))
      .mockResolvedValueOnce(createDecodedVideoFrame(33333));
    const init = jest.fn().mockResolvedValue(undefined);
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(true),
      init,
      decode,
      codedSize: jest.fn(),
      decoderConfig: jest.fn().mockReturnValue({ codec: "hvc1.1.6.L93.B0" }),
      resetForSeek: jest.fn(),
      lastImageBitmap: undefined,
      lastVideoFrame: undefined,
    } as unknown as ImageRenderable["videoPlayer"];

    const originalCreateImageBitmap = self.createImageBitmap;
    const createImageBitmapSpy = jest.fn().mockResolvedValue(new ImageBitmap());
    self.createImageBitmap = createImageBitmapSpy;

    // Prime #codec so decodeImage enters the video path
    renderable.setImage(createH265Frame(h265Keyframe));

    // @ts-expect-error decodeImage is protected, but ok to use on tests
    await renderable.decodeImage(createH265Frame(h265Keyframe, { sec: 0, nsec: 0 }), 100);
    // @ts-expect-error decodeImage is protected, but ok to use on tests
    await renderable.decodeImage(createH265Frame(h265DeltaFrame, { sec: 0, nsec: 16666666 }), 100);
    // @ts-expect-error decodeImage is protected, but ok to use on tests
    await renderable.decodeImage(createH265Frame(h265DeltaFrame, { sec: 0, nsec: 33333333 }), 100);

    expect(decode).toHaveBeenNthCalledWith(1, expect.any(Uint8Array), 0, "key");
    expect(decode).toHaveBeenNthCalledWith(2, expect.any(Uint8Array), 16666, "delta");
    expect(decode).toHaveBeenNthCalledWith(3, expect.any(Uint8Array), 33333, "delta");
    expect(init).toHaveBeenCalledTimes(1); // Only the first keyframe triggers init;

    self.createImageBitmap = originalCreateImageBitmap;
  });

  it("should bound GOP history by frame count and reset byte accounting on format change", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    jest.spyOn(renderable, "update").mockImplementation(() => undefined);
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(true),
      init: jest.fn().mockResolvedValue(undefined),
      decode: jest
        .fn<Promise<VideoFrame>, [Uint8Array, number]>()
        .mockImplementation(async (_data, timestampMicros) =>
          createDecodedVideoFrame(timestampMicros),
        ),
      codedSize: jest.fn(),
      decoderConfig: jest.fn().mockReturnValue({ codec: "hvc1.1.6.L93.B0" }),
      resetForSeek: jest.fn(),
      lastImageBitmap: undefined,
      lastVideoFrame: undefined,
    } as unknown as ImageRenderable["videoPlayer"];

    const originalCreateImageBitmap = self.createImageBitmap;
    self.createImageBitmap = jest.fn().mockImplementation(async () => new ImageBitmap());
    const timestamp = (index: number) => ({
      sec: Math.floor(index / 1000),
      nsec: (index % 1000) * 1_000_000,
    });

    await decodeAndSettle(renderable, h265Keyframe, timestamp(0));
    for (let index = 1; index <= 2000; index++) {
      // @ts-expect-error decodeImage is protected, but ok to use in tests
      await renderable.decodeImage(createH265Frame(h265DeltaFrame, timestamp(index)));
    }

    // A 2001-frame GOP has no later recovery boundary, so retaining a delta-only suffix would be
    // useless. The cache fails closed until the next complete keyframe.
    expect(renderable.getVideoBufferStats()).toMatchObject({
      historyBytes: 0,
      historyFrames: 0,
    });
    // @ts-expect-error decodeImage is protected, but ok to use in tests
    await renderable.decodeImage(createH265Frame(h265Keyframe, timestamp(2001)));
    expect(renderable.getVideoBufferStats()).toMatchObject({
      historyBytes: h265Keyframe.byteLength,
      historyFrames: 1,
    });

    renderable.setImage({
      ...createH265Frame(h265Keyframe, timestamp(2002)),
      format: "h264",
    });
    expect(renderable.getVideoBufferStats()).toMatchObject({
      historyBytes: 0,
      historyFrames: 0,
    });

    self.createImageBitmap = originalCreateImageBitmap;
  });

  it("should replay h265 GOP when seeking to a P frame", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    const replayFrame = createDecodedVideoFrame(33333);
    const consumeData = (data: Uint8Array) => {
      expect(data.byteLength).toBeGreaterThan(0);
      data.fill(0);
    };
    const decode = jest.fn(
      async (data: Uint8Array, timestampMicros: number): Promise<VideoFrame | undefined> => {
        consumeData(data);
        return createDecodedVideoFrame(timestampMicros);
      },
    );
    const decodeFrames = jest.fn(async (frames: { data: Uint8Array }[]) => {
      for (const frame of frames) {
        expect(frame.data.byteLength).toBeGreaterThan(0);
        expect(frame.data.some((value) => value !== 0)).toBe(true);
        consumeData(frame.data);
      }
      return { type: "target", frame: replayFrame };
    });
    const init = jest.fn().mockResolvedValue(undefined);
    const resetForSeek = jest.fn();
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(true),
      init,
      decode,
      decodeFrames,
      codedSize: jest.fn(),
      decoderConfig: jest.fn().mockReturnValue({ codec: "hvc1.1.6.L93.B0" }),
      resetForSeek,
      lastImageBitmap: undefined,
      lastVideoFrame: undefined,
    } as unknown as ImageRenderable["videoPlayer"];

    const originalCreateImageBitmap = self.createImageBitmap;
    const replayBitmap = new ImageBitmap();
    self.createImageBitmap = jest.fn().mockResolvedValue(replayBitmap);

    // Prime #codec so decodeImage enters the video path
    renderable.setImage(createH265Frame(h265Keyframe));

    // @ts-expect-error decodeImage is protected, but ok to use on tests
    await renderable.decodeImage(createH265Frame(h265Keyframe.slice(), { sec: 0, nsec: 0 }), 100);
    // @ts-expect-error decodeImage is protected, but ok to use on tests
    await renderable.decodeImage(
      createH265Frame(h265DeltaFrame.slice(), { sec: 0, nsec: 33333333 }),
      100,
    );
    // @ts-expect-error decodeImage is protected, but ok to use on tests
    await renderable.decodeImage(
      createH265Frame(h265DeltaFrame.slice(), { sec: 0, nsec: 66666666 }),
      100,
    );
    // @ts-expect-error decodeImage is protected, but ok to use on tests
    const bitmap = await renderable.decodeImage(
      createH265Frame(h265DeltaFrame.slice(), { sec: 0, nsec: 33333333 }),
      100,
    );

    expect(bitmap).toBe(replayBitmap);
    expect(resetForSeek).toHaveBeenCalled();
    expect(init).toHaveBeenCalledWith({ codec: "hvc1.1.6.L93.B0" });
    expect(decodeFrames).toHaveBeenCalledWith([
      { data: expect.any(Uint8Array), timestampMicros: 0, type: "key" },
      { data: expect.any(Uint8Array), timestampMicros: 33333, type: "delta" },
    ]);

    self.createImageBitmap = originalCreateImageBitmap;
  });

  it("should wait for a new h265 keyframe after a decode error", async () => {
    const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
    jest.spyOn(renderable, "update").mockImplementation(() => undefined);
    const init = jest.fn().mockResolvedValue(undefined);
    const decode = jest
      .fn<Promise<VideoFrame | undefined>, [Uint8Array, number, "key" | "delta"]>()
      .mockResolvedValueOnce(createDecodedVideoFrame(0))
      .mockResolvedValueOnce(createDecodedVideoFrame(33333))
      .mockResolvedValueOnce(createDecodedVideoFrame(66666));
    const resetForSeek = jest.fn(() => {
      if (renderable.videoPlayer) {
        renderable.videoPlayer.lastImageBitmap = undefined;
      }
    });
    const lastImageBitmap = new ImageBitmap();
    renderable.videoPlayer = {
      isInitialized: jest.fn().mockReturnValue(true),
      init,
      decode,
      codedSize: jest.fn(),
      decoderConfig: jest.fn().mockReturnValue({ codec: "hvc1.1.6.L93.B0" }),
      resetForSeek,
      lastImageBitmap,
      lastVideoFrame: undefined,
    } as unknown as ImageRenderable["videoPlayer"];

    const originalCreateImageBitmap = self.createImageBitmap;
    const createImageBitmapSpy = jest.fn().mockImplementation(async () => new ImageBitmap());
    self.createImageBitmap = createImageBitmapSpy;

    // GIVEN — codec is primed via setImage so #codec is initialized
    await decodeAndSettle(renderable, h265Keyframe);

    // @ts-expect-error decodeImage is protected, but ok to use on tests
    await renderable.decodeImage(createH265Frame(h265DeltaFrame, { sec: 0, nsec: 33333333 }), 100);

    const bitmapBeforeError = renderable.videoPlayer?.lastImageBitmap;

    // WHEN — a decode error occurs and subsequent frames arrive
    // @ts-expect-error handleVideoPlayerError is protected, but ok to use on tests
    renderable.handleVideoPlayerError(new Error("Decoding error"));
    (console.error as jest.Mock).mockClear();

    // @ts-expect-error decodeImage is protected, but ok to use on tests
    const skipped = await renderable.decodeImage(
      createH265Frame(h265DeltaFrame, { sec: 0, nsec: 66666666 }),
      100,
    );
    // @ts-expect-error decodeImage is protected, but ok to use on tests
    await renderable.decodeImage(createH265Frame(h265Keyframe, { sec: 0, nsec: 83333333 }), 100);

    // THEN — delta after error is skipped, new keyframe reinitializes the decoder
    expect(skipped).not.toBe(bitmapBeforeError);
    expect(decode).toHaveBeenCalledTimes(3);
    expect(decode).toHaveBeenNthCalledWith(1, expect.any(Uint8Array), 0, "key");
    expect(decode).toHaveBeenNthCalledWith(2, expect.any(Uint8Array), 33333, "delta");
    expect(decode).toHaveBeenNthCalledWith(3, expect.any(Uint8Array), 83333, "key");
    expect(resetForSeek).toHaveBeenCalledTimes(2); // Error handler + codec reinit
    expect(init).toHaveBeenCalledTimes(2); // Prime init + reinit after error recovery

    self.createImageBitmap = originalCreateImageBitmap;
  });
});

it("uses the native MSE decoder for HTTP H264 while retaining the image renderable texture", async () => {
  jest.clearAllMocks();
  const bitmap = new ImageBitmap();
  jest.spyOn(self, "createImageBitmap").mockResolvedValue(bitmap);
  const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
  jest.spyOn(VideoPlayer, "IsSupported").mockReturnValue(false);
  jest.spyOn(MediaSourceVideoPlayer, "IsSupported").mockReturnValue(true);
  jest.spyOn(MediaSourceVideoPlayer.prototype, "isInitialized").mockReturnValue(true);
  jest.spyOn(MediaSourceVideoPlayer.prototype, "init").mockResolvedValue(undefined);
  const decode = jest
    .spyOn(MediaSourceVideoPlayer.prototype, "decode")
    .mockResolvedValue(createDecodedVideoFrame(0));
  const image: CompressedVideo = {
    format: "h264",
    timestamp: { sec: 42, nsec: 17 },
    frame_id: "camera",
    data: Uint8Array.from(
      Buffer.from(
        "000000016742c033da00f0010fa10000030001000003003c8f1832a00000000168ce0fc800000001658884",
        "hex",
      ),
    ),
  };
  try {
    renderable.setImage(image, 1280);
    renderable.flushPendingDecodes();
    await renderable.settleVideoDecodes();
    expect(renderable.videoPlayer).toBeInstanceOf(MediaSourceVideoPlayer);
    expect(decode).toHaveBeenCalledWith(image.data, 0, "key");
    expect(renderable.getDecodedImage()).toBe(bitmap);
    expect(mockAddToTopic).not.toHaveBeenCalled();
    expect(renderable.userData.texture).toBeInstanceOf(THREE.CanvasTexture);
  } finally {
    renderable.dispose();
    jest.restoreAllMocks();
  }
});

it("feeds the live HTTP camera without seeking and drops pending output when parked", async () => {
  jest.clearAllMocks();
  const bitmap = new ImageBitmap();
  jest.spyOn(self, "createImageBitmap").mockResolvedValue(bitmap);
  const liveRenderer: IRenderer = Object.assign(Object.create(mockRenderer) as IRenderer, {
    liveImageStream: true,
  });
  const renderable = new ImageRenderable(
    mockUserData.topic,
    liveRenderer,
    { ...mockUserData },
  );
  jest.spyOn(VideoPlayer, "IsSupported").mockReturnValue(false);
  jest.spyOn(MediaSourceVideoPlayer, "IsSupported").mockReturnValue(true);
  jest
    .spyOn(MediaSourceVideoPlayer.prototype, "isInitialized")
    .mockReturnValue(true);
  jest
    .spyOn(MediaSourceVideoPlayer.prototype, "init")
    .mockResolvedValue(undefined);
  const append = jest
    .spyOn(MediaSourceVideoPlayer.prototype, "appendLive")
    .mockResolvedValue();
  const seek = jest.spyOn(MediaSourceVideoPlayer.prototype, "decode");
  const reset = jest.spyOn(MediaSourceVideoPlayer.prototype, "resetForSeek");
  const image: CompressedVideo = {
    format: "h264",
    timestamp: { sec: 42, nsec: 17 },
    frame_id: "camera",
    data: Uint8Array.from(
      Buffer.from(
        "000000016742c033da00f0010fa10000030001000003003c8f1832a00000000168ce0fc800000001658884",
        "hex",
      ),
    ),
  };
  try {
    renderable.setImage(image, 1280);
    renderable.flushPendingDecodes();
    await renderable.settleVideoDecodes();
    expect(append).toHaveBeenCalledWith(
      { data: image.data, timestampMicros: 0, type: "key" },
      expect.any(Function),
    );
    expect(seek).not.toHaveBeenCalled();
    expect(renderable.getVideoBufferStats().historyFrames).toBe(0);
    expect(renderable.getDecodedImage()).toBeUndefined();

    const present = append.mock.calls[0]![1];
    const frame = createDecodedVideoFrame();
    present(frame);
    expect(renderable.getDecodedImage()).toBe(frame);
    renderable.setCanvasVisibility("hidden");
    expect(reset).toHaveBeenCalledTimes(1);

    const stalled = createDecodedVideoFrame();
    present(stalled);
    expect(stalled.close).toHaveBeenCalledTimes(1);
    expect(renderable.getDecodedImage()).toBe(frame);
  } finally {
    renderable.dispose();
    jest.restoreAllMocks();
  }
});

it("scans each live H.264 payload for its keyframe once", async () => {
  jest.clearAllMocks();
  jest.spyOn(self, "createImageBitmap").mockResolvedValue(new ImageBitmap());
  const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
  jest.spyOn(renderable, "update").mockImplementation(() => undefined);
  const decode = jest.fn(
    async (_data: Uint8Array, timestampMicros: number, _type: "key" | "delta") =>
      createDecodedVideoFrame(timestampMicros),
  );
  renderable.videoPlayer = {
    isInitialized: jest.fn().mockReturnValue(true),
    init: jest.fn().mockResolvedValue(undefined),
    decode,
    codedSize: jest.fn(),
    decoderConfig: jest.fn(),
    resetForSeek: jest.fn(),
    close: jest.fn(),
    lastImageBitmap: undefined,
    lastVideoFrame: undefined,
  } as unknown as ImageRenderable["videoPlayer"];
  const isKeyframe = jest.spyOn(H264, "IsKeyframe");
  const keyframe = Uint8Array.from(
    Buffer.from(
      "000000016742c033da00f0010fa10000030001000003003c8f1832a00000000168ce0fc800000001658884",
      "hex",
    ),
  );
  const delta = Uint8Array.from([0, 0, 0, 1, 0x41, 0x9a, 0x02, 0x03]);
  const frames = [keyframe, delta, delta, delta];
  try {
    frames.forEach((data, index) => {
      renderable.setImage({
        format: "h264",
        timestamp: { sec: 1, nsec: index * 33_333_333 },
        frame_id: "camera",
        data,
      });
    });
    renderable.flushPendingDecodes();
    await renderable.settleVideoDecodes();
    expect(decode.mock.calls.map((call) => call[2])).toEqual(["key", "delta", "delta", "delta"]);
    // The recovery-point classification in setImage is reused by prepareVideoFrame.
    expect(isKeyframe).toHaveBeenCalledTimes(frames.length);
  } finally {
    renderable.dispose();
    jest.restoreAllMocks();
  }
});

it("shares one black frame and one texture upload while video waits for a keyframe", async () => {
  jest.clearAllMocks();
  const created: ImageBitmap[] = [];
  jest.spyOn(self, "createImageBitmap").mockImplementation(async (source) => {
    const { width, height, codedWidth, codedHeight } = source as Partial<ImageData & VideoFrame>;
    const bitmap = Object.assign(new ImageBitmap(), {
      width: width ?? codedWidth,
      height: height ?? codedHeight,
      close: jest.fn(),
    });
    created.push(bitmap);
    return bitmap;
  });
  const renderable = new ImageRenderable(mockUserData.topic, mockRenderer, { ...mockUserData });
  renderable.videoPlayer = {
    isInitialized: jest.fn().mockReturnValue(true),
    init: jest.fn().mockResolvedValue(undefined),
    decode: jest.fn(async (_data: Uint8Array, timestampMicros: number) =>
      createDecodedVideoFrame(timestampMicros),
    ),
    codedSize: jest.fn().mockReturnValue({ width: 64, height: 36 }),
    decoderConfig: jest.fn(),
    resetForSeek: jest.fn(),
    close: jest.fn(),
    lastImageBitmap: undefined,
    lastVideoFrame: undefined,
  } as unknown as ImageRenderable["videoPlayer"];
  const delta = Uint8Array.from([0, 0, 0, 1, 0x41, 0x9a, 0x02, 0x03]);
  const keyframe = Uint8Array.from(
    Buffer.from(
      "000000016742c033da00f0010fa10000030001000003003c8f1832a00000000168ce0fc800000001658884",
      "hex",
    ),
  );
  const present = async (data: Uint8Array, index: number) => {
    renderable.setImage({
      format: "h264",
      timestamp: { sec: 1, nsec: index * 33_333_333 },
      frame_id: "camera",
      data,
    });
    renderable.flushPendingDecodes();
    await renderable.settleVideoDecodes();
  };
  try {
    // A stream joined mid-GOP: every delta before the first IDR shows the same black frame.
    for (let index = 0; index < 5; index++) {
      await present(delta, index);
    }
    expect(created).toHaveLength(1);
    const waitFrame = created[0]! as ImageBitmap & { close: jest.Mock };
    expect(renderable.getDecodedImage()).toBe(waitFrame);
    expect(renderable.userData.texture?.image).toBe(waitFrame);
    // Created with needsUpdate once; re-presenting the attached bitmap adds no upload.
    expect(renderable.userData.texture?.version).toBe(1);

    await present(keyframe, 5);
    expect(created).toHaveLength(2);
    expect(renderable.getDecodedImage()).toBe(created[1]);
    expect(waitFrame.close).toHaveBeenCalled();
  } finally {
    renderable.dispose();
    jest.restoreAllMocks();
  }
});
