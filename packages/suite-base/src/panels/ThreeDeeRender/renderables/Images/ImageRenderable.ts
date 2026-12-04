// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as _ from "lodash-es";
import * as THREE from "three";
import { assert } from "ts-essentials";

import {
  EncodedVideoFrame,
  H264,
  H264NaluType,
  H265,
  VideoCodec,
  VideoPlayer,
  canonicalVideoCodec,
  videoCodecNeedsKeyframeReplay,
} from "@lichtblick/den/video";
import Logger from "@lichtblick/log";
import { toNanoSec } from "@lichtblick/rostime";
import { ICameraModel } from "@lichtblick/suite";
import {
  CanvasVisibility,
  IRenderer,
} from "@lichtblick/suite-base/panels/ThreeDeeRender/IRenderer";
import { BaseUserData, Renderable } from "@lichtblick/suite-base/panels/ThreeDeeRender/Renderable";
import { stringToRgba } from "@lichtblick/suite-base/panels/ThreeDeeRender/color";
import {
  clampBrightness,
  clampContrast,
} from "@lichtblick/suite-base/panels/ThreeDeeRender/renderables/ImageMode/utils";
import { WorkerImageDecoder } from "@lichtblick/suite-base/panels/ThreeDeeRender/renderables/Images/WorkerImageDecoder";
import { projectPixel } from "@lichtblick/suite-base/panels/ThreeDeeRender/renderables/projections";
import { RosValue } from "@lichtblick/suite-base/players/types";

import { BoundedVideoFrameQueue } from "./BoundedVideoFrameQueue";
import { AnyImage, CompressedVideo } from "./ImageTypes";
import { MediaSourceVideoPlayer } from "./MediaSourceVideoPlayer";
import {
  PresentableImage,
  VideoFrameTexture,
  isVideoFrame,
  presentableImageSize,
} from "./VideoFrameTexture";
import {
  createImageBitmapMaybeResized,
  decodeCompressedImageToBitmap,
  decodeCompressedVideoToBitmap,
  emptyVideoFrame,
  prepareVideoFrame,
} from "./decodeImage";
import { PreparedVideoFrame, PreparedVideoFrameStatus } from "./types";
import { CameraInfo } from "../../ros";
import {
  DECODE_IMAGE_ERR_KEY,
  FRAGMENT_SHADER,
  IMAGE_TOPIC_PATH,
  INITIAL_BRIGHTNESS,
  INITIAL_CONTRAST,
  VERTEX_SHADER,
} from "../ImageMode/constants";
import { ColorModeSettings } from "../colorMode";

const log = Logger.getLogger(__filename);
export interface ImageRenderableSettings extends Partial<ColorModeSettings> {
  visible: boolean;
  frameLocked?: boolean;
  cameraInfoTopic: string | undefined;
  distance: number;
  planarProjectionFactor: number;
  color: string;
  brightness: number;
  contrast: number;
}

const DEFAULT_DISTANCE = 1;
const DEFAULT_PLANAR_PROJECTION_FACTOR = 0;
export const IMAGE_RENDERABLE_DEFAULT_SETTINGS: ImageRenderableSettings = {
  visible: false,
  frameLocked: true,
  cameraInfoTopic: undefined,
  distance: DEFAULT_DISTANCE,
  planarProjectionFactor: DEFAULT_PLANAR_PROJECTION_FACTOR,
  color: "#ffffff",
  brightness: INITIAL_BRIGHTNESS,
  contrast: INITIAL_CONTRAST,
};

const VIDEO_TIMESTAMP_JITTER_NS = 5_000_000n;

/**
 * Per-renderable cap on the GOP backfill cache (`#videoFrameHistory`).
 *
 * The cache lets us reconstruct a frame on a backward seek by replaying the most recent keyframe
 * plus all P-frames up to the seek target. To keep that replay possible without unbounded growth
 * we need to hold at least one full GOP plus some slack for codec implementations that emit
 * longer-than-typical key-to-key distances.
 *
 * Real-world H.265 recordings encountered so far use keyframe intervals on the order of 1–10 s
 * (≈30–600 frames at 30–60 fps). 2000 frames covers several such GOPs, but only while the byte
 * ceiling below also permits them. The cache owns at most 64 MiB of encoded payload per topic;
 * entry objects, the live decode queue, active frames, and WebCodecs internal memory are separate.
 */
const MAX_VIDEO_FRAME_HISTORY = 2000;

/**
 * Byte ceiling for the GOP backfill cache, applied alongside {@link MAX_VIDEO_FRAME_HISTORY}. The
 * frame-count cap alone does not bound memory on high-bitrate streams, where 2000 encoded payloads
 * can reach hundreds of MB. Whichever limit is hit first evicts complete old GOPs; if one GOP
 * itself cannot fit, replay caching pauses until the next complete recovery point.
 */
const MAX_VIDEO_FRAME_HISTORY_BYTES = 64 * 1024 * 1024;

/**
 * Per-topic live decode backlog. The 2000-frame ceiling preserves existing long-GOP seek backfill,
 * while the independent 64 MiB payload ceiling makes slow/stalled WebCodecs decoding finite.
 */
const MAX_PENDING_VIDEO_DECODE_FRAMES = 2000;
const MAX_PENDING_VIDEO_DECODE_BYTES = 64 * 1024 * 1024;
// Keep limited parallelism for independent bitmap decoders without building an unbounded backlog.
const MAX_CONCURRENT_IMAGE_DECODES = 2;
// A busy live decoder must still publish progress. This is not a playback FPS cap:
// when caught up, every decoded frame is presented without waiting for this interval.
const MAX_VIDEO_PRESENTATION_GAP_MS = 100;

type PendingVideoDecode = {
  image: AnyImage;
  resizeWidth?: number;
  onDecoded?: () => void;
  seq: number;
  /** H.264 frame type found while classifying the recovery point, reused by the decoder. */
  videoFrameType?: EncodedVideoFrame["type"];
};

type DecodeOptions = {
  videoFrame?: boolean;
  videoDecodeEpoch?: number;
  videoFrameType?: EncodedVideoFrame["type"];
};

type PreparedIncomingVideoFrame = {
  preparedFrame: PreparedVideoFrame;
  messageTime: bigint;
  timestampMicros: number;
};

type VideoFrameHistoryEntry = {
  frame: CompressedVideo;
  type: "key" | "delta";
  decoderConfig?: VideoDecoderConfig;
  timestampMicros: number;
};

export type ImageUserData = BaseUserData & {
  topic: string;
  settings: ImageRenderableSettings;
  firstMessageTime: bigint | undefined;
  cameraInfo: CameraInfo | undefined;
  cameraModel: ICameraModel | undefined;
  image: AnyImage | undefined;
  texture: THREE.Texture | undefined;
  // The material should use ShaderMaterial so we can use custom shaders to apply effects like brightness and contrast
  material: THREE.ShaderMaterial | undefined;
  geometry: THREE.PlaneGeometry | undefined;
  mesh: THREE.Mesh | undefined;
};

/**
 * Close an ImageBitmap or VideoFrame defensively. Per spec `close()` on an
 * already-detached resource is a no-op, but `userData.texture.image` and
 * `#decodedImage` aliasing is an implicit invariant of this class; guard so a
 * future aliasing change degrades to a logged warning instead of a crash.
 */
function closeGraphicResource(resource: { close: () => void } | undefined): void {
  try {
    resource?.close();
  } catch (err) {
    log.warn("Failed to close graphic resource", err);
  }
}

/** Presented images holding decoder or GPU memory until closed (ImageData is plain memory). */
type ClosableImage = ImageBitmap | VideoFrame;

function isClosableImage(value: unknown): value is ClosableImage {
  return value instanceof ImageBitmap || isVideoFrame(value);
}

function isCompleteVideoRecoveryPoint(frame: CompressedVideo, codec: VideoCodec): boolean {
  return classifyVideoFrame(frame, codec).isRecoveryPoint;
}

/**
 * Classify an incoming frame once. For H.264 the keyframe scan that decides the recovery point is
 * also the decoder's frame type, so the payload is walked once per message instead of again in
 * `prepareVideoFrame`.
 */
function classifyVideoFrame(
  frame: CompressedVideo,
  codec: VideoCodec,
): { isRecoveryPoint: boolean; h264Type?: EncodedVideoFrame["type"] } {
  switch (codec) {
    case VideoCodec.H264: {
      const isKeyframe = H264.IsKeyframe(frame.data);
      return {
        isRecoveryPoint:
          isKeyframe &&
          H264.GetFirstNALUOfType(frame.data, H264NaluType.SPS) != undefined &&
          H264.GetFirstNALUOfType(frame.data, H264NaluType.PPS) != undefined,
        h264Type: isKeyframe ? "key" : "delta",
      };
    }
    case VideoCodec.H265: {
      const frameInfo = H265.InspectFrame(frame.data);
      return { isRecoveryPoint: frameInfo.isKeyframe && frameInfo.hasRequiredParameterSets };
    }
  }
}

export class ImageRenderable extends Renderable<ImageUserData> {
  // A lazily instantiated player for compressed video
  public videoPlayer: VideoPlayer | MediaSourceVideoPlayer | undefined;

  // Make sure that everything is build the first time we render
  // set when camera info or image changes
  #geometryNeedsUpdate = true;
  // set when geometry or material reference changes
  #meshNeedsUpdate = true;
  // set when image changes
  #textureNeedsUpdate = true;
  // set when material or texture changes
  #materialNeedsUpdate = true;

  #renderBehindScene: boolean = false;

  #isUpdating = false;

  // A decoded VideoFrame is presented directly (no bitmap copy) when it needs no resize.
  #decodedImage?: PresentableImage;
  // Black frame shared by consecutive delta frames while video waits for a keyframe.
  #keyframeWaitBitmap?: ImageBitmap;
  protected decoder?: WorkerImageDecoder;
  #receivedImageSequenceNumber = 0;
  #displayedImageSequenceNumber = 0;
  #showingErrorImage = false;
  // Independent images need no GOP: keep only the newest waiting frame and two active decodes.
  // Coalesce before worker postMessage/createImageBitmap, not after the expensive work.
  #pendingImageDecode: PendingVideoDecode | undefined;
  #activeImageDecodes = 0;
  // Decoder config parsed from the most recent keyframe. Delta frames carry no parameter sets, so
  // they reuse this instead of reparsing the SPS.
  #cachedVideoDecoderConfig?: VideoDecoderConfig;
  #videoFirstMessageTime: bigint | undefined;
  #lastVideoMessageTime: bigint | undefined;
  #lastQueuedVideoMessageTime: bigint | undefined;
  #waitingForVideoKeyframe = false;
  #canReplayVideoGop = false;
  // Resolves when the in-flight video decode drain (started by `flushPendingDecodes`) settles.
  // Used to gate the panel's frame barrier on a seek so the cursor parks until the seek frame
  // is actually decoded and painted, instead of resuming play before the image is ready.
  #activeVideoDecode: Promise<void> | undefined;
  #liveResizeInFlight = false;
  #lastVideoPresentationTime = performance.now();
  #videoSeekInProgress = false;
  // Queue compaction invalidates the decoder's dependency state, but resetting WebCodecs while the
  // current frame is still awaiting output can abort that promise. Defer the reset to the next
  // drain boundary, after the active frame settles and before the retained recovery suffix starts.
  #pendingVideoResetRequired = false;
  // Incremented when queue pressure invalidates the active dependency chain. A frame that settles
  // after its epoch was superseded must not render or report an error over the retained recovery.
  #videoDecodeEpoch = 0;
  readonly #pendingVideoDecodeQueue = new BoundedVideoFrameQueue<PendingVideoDecode>(
    MAX_PENDING_VIDEO_DECODE_FRAMES,
    MAX_PENDING_VIDEO_DECODE_BYTES,
  );
  #videoFrameHistory: VideoFrameHistoryEntry[] = [];
  #videoFrameHistoryBytes = 0;

  #disposed = false;
  // False while the owning renderer's canvas is off screen (parked embed, collapsed panel). Then
  // nothing is decoded, converted or uploaded: independent images keep only the newest pending
  // image and video keeps only its newest GOP, so returning costs at most one GOP of decoding.
  #canvasVisible = true;

  #videoFormat: string | undefined;
  // Cache canonical codec normalization by incoming format string to avoid repeated prefix checks
  // while still handling format changes on a reused renderable instance.
  readonly #codecByFormat = new Map<string, VideoCodec | undefined>();
  #codec: VideoCodec | undefined;

  public constructor(topicName: string, renderer: IRenderer, userData: ImageUserData) {
    super(topicName, renderer, userData);
  }

  protected isDisposed(): boolean {
    return this.#disposed;
  }

  #usesLiveMediaSource(): boolean {
    return (
      this.renderer.liveImageStream === true &&
      this.videoPlayer instanceof MediaSourceVideoPlayer
    );
  }

  public setCanvasVisibility(visibility: CanvasVisibility): void {
    const visible = visibility === "visible";
    if (this.#canvasVisible === visible) {
      return;
    }
    this.#canvasVisible = visible;
    if (!visible && this.#usesLiveMediaSource()) {
      this.resetVideoForSeek();
      this.#videoSeekInProgress = false;
    }
    if (
      visible &&
      this.#pendingImageDecode != undefined &&
      this.#activeImageDecodes < MAX_CONCURRENT_IMAGE_DECODES
    ) {
      this.#activeImageDecodes++;
      void this.#drainPendingImageDecodes();
    }
    // Video resumes with the next frame's flushPendingDecodes; the renderer queues that frame.
  }

  public getDecodedImage(): PresentableImage | undefined {
    return this.#decodedImage;
  }

  public getVideoBufferStats(): {
    historyBytes: number;
    historyFrames: number;
    pendingBytes: number;
    pendingFrames: number;
  } {
    return {
      historyBytes: this.#videoFrameHistoryBytes,
      historyFrames: this.#videoFrameHistory.length,
      pendingBytes: this.#pendingVideoDecodeQueue.getSizeInBytes(),
      pendingFrames: this.#pendingVideoDecodeQueue.getLength(),
    };
  }

  public override dispose(): void {
    this.#disposed = true;
    this.#pendingImageDecode = undefined;
    const textureImage: unknown = this.userData.texture?.image;
    if (isClosableImage(textureImage)) {
      this.#releaseImage(textureImage);
    }
    if (isClosableImage(this.#decodedImage) && this.#decodedImage !== textureImage) {
      this.#releaseImage(this.#decodedImage);
    }
    if (this.#keyframeWaitBitmap != undefined) {
      this.#releaseImage(this.#keyframeWaitBitmap);
    }
    this.userData.texture?.dispose();
    this.userData.material?.dispose();
    this.userData.geometry?.dispose();
    this.videoPlayer?.close();
    this.decoder?.terminate();
    // Release the GOP backfill cache. Entries hold frame references and replay metadata for up to
    // MAX_VIDEO_FRAME_HISTORY timestamps; clearing on dispose keeps per-renderable memory bounded.
    this.#videoFrameHistory.length = 0;
    this.#videoFrameHistoryBytes = 0;
    this.#pendingVideoDecodeQueue.clear();
    super.dispose();
  }

  public updateHeaderInfo(): void {
    assert(this.userData.image, "updateHeaderInfo called without image");

    // If there is camera info, the frameId comes from the camera info since the user may have
    // selected camera info with a different frame than our image frame.
    //
    // If there is no camera info, we fall back to the image's frame
    const image = this.userData.image;
    const rawFrameId =
      this.userData.cameraInfo?.header.frame_id ??
      ("header" in image ? image.header.frame_id : image.frame_id);
    this.userData.frameId =
      typeof rawFrameId === "string" ? this.renderer.normalizeFrameId(rawFrameId) : rawFrameId;
    this.userData.messageTime = toNanoSec("header" in image ? image.header.stamp : image.timestamp);
  }

  public override details(): Record<string, RosValue> {
    return { image: this.userData.image, camera_info: this.userData.cameraInfo };
  }

  public setRenderBehindScene(): void {
    this.#renderBehindScene = true;
    this.#materialNeedsUpdate = true;
    this.#meshNeedsUpdate = true;
  }

  // Renderable should only need to care about the model
  public setCameraModel(cameraModel: ICameraModel): void {
    this.#geometryNeedsUpdate ||= this.userData.cameraModel !== cameraModel;
    this.userData.cameraModel = cameraModel;
  }

  public setSettings(newSettings: ImageRenderableSettings): void {
    const prevSettings = this.userData.settings;
    if (prevSettings.cameraInfoTopic !== newSettings.cameraInfoTopic) {
      // clear mesh since it is no longer showing userData accurately
      if (this.userData.mesh != undefined) {
        this.remove(this.userData.mesh);
      }
      this.userData.mesh = undefined;
      this.#geometryNeedsUpdate = true;
    }
    if (
      prevSettings.distance !== newSettings.distance ||
      newSettings.planarProjectionFactor !== prevSettings.planarProjectionFactor
    ) {
      this.#geometryNeedsUpdate = true;
    }

    if (
      newSettings.color !== prevSettings.color ||
      prevSettings.brightness !== newSettings.brightness ||
      prevSettings.contrast !== newSettings.contrast
    ) {
      this.#materialNeedsUpdate = true;
    }

    if (
      prevSettings.colorMode !== newSettings.colorMode ||
      prevSettings.flatColor !== newSettings.flatColor ||
      !_.isEqual(prevSettings.gradient, newSettings.gradient) ||
      prevSettings.colorMap !== newSettings.colorMap ||
      prevSettings.minValue !== newSettings.minValue ||
      prevSettings.maxValue !== newSettings.maxValue
    ) {
      this.userData.settings = newSettings;
      // Decode the current image again, which takes into account the new options
      const image = this.userData.image;
      if (image) {
        this.setImage(image);
      }
      return;
    }

    this.userData.settings = newSettings;
  }

  public setImage(image: AnyImage, resizeWidth?: number, onDecoded?: () => void): void {
    if (this.isDisposed()) {
      return;
    }
    this.userData.image = image;

    // Only accepted work may advance the presentation watermark. A duplicate
    // video message must not make the actual queued tail look obsolete.
    const seq = this.#receivedImageSequenceNumber + 1;
    const incomingFormat = "format" in image ? image.format : undefined;
    const incomingCodec =
      incomingFormat == undefined ? undefined : this.#cachedCanonicalCodec(incomingFormat);
    const incomingVideoFormat = incomingCodec == undefined ? undefined : incomingFormat;
    if (incomingCodec !== this.#codec || incomingVideoFormat !== this.#videoFormat) {
      this.#resetCodecStateForFormatChange(incomingCodec, incomingVideoFormat);
    }
    const codec = this.#codec;

    if (codec != undefined) {
      const videoImage = image as CompressedVideo;
      const messageTime = toNanoSec(videoImage.timestamp);
      // Duplicate exact-timestamp resubmission — `expandVideoSeekBackfill` can include the
      // already-delivered target frame alongside its preceding GOP. Suppress the redundant decode.
      // Only apply this dedupe when the decoder is in a healthy initialized state; after a seek
      // reset (decoder uninitialized) we must allow the keyframe through even if its timestamp
      // matches the last queued one from the previous epoch.
      const isVideoPlayerHealthy = this.videoPlayer?.isInitialized() === true;
      if (
        isVideoPlayerHealthy &&
        !this.#waitingForVideoKeyframe &&
        messageTime === this.#lastQueuedVideoMessageTime
      ) {
        return;
      }
      // A backward jump detected at enqueue time means anything still queued is a pre-seek
      // leftover that must be dropped before this frame's GOP arrives. For non-replay codecs the
      // same signal also flips us from parallel decode into the queue + drain path so the
      // keyframe in the incoming GOP fully processes — and clears `#waitingForVideoKeyframe` —
      // before any P-frame in that GOP evaluates that gate inside `decodeImage`.
      const backwardSeekDetected =
        this.#lastQueuedVideoMessageTime != undefined &&
        messageTime < this.#lastQueuedVideoMessageTime &&
        this.#lastQueuedVideoMessageTime - messageTime > VIDEO_TIMESTAMP_JITTER_NS;

      if (backwardSeekDetected) {
        this.#pendingVideoDecodeQueue.clear();
        this.#videoDecodeEpoch++;
        this.#videoSeekInProgress = true;
      }
      this.#lastQueuedVideoMessageTime = messageTime;

      // All video codecs go through the single drain pipeline. The drain decodes serially (which
      // every codec needs after a seek so the keyframe clears `#waitingForVideoKeyframe` before
      // its P-frames evaluate that gate). Short bursts and seek backfill publish their final frame;
      // live overload also publishes periodic progress rather than waiting forever to catch up.
      // It also makes the in-flight work awaitable through `#activeVideoDecode`, so a
      // pause stops painting at the current frame instead of letting orphaned parallel decodes
      // keep drawing for a second after stop.
      const { isRecoveryPoint, h264Type } = classifyVideoFrame(videoImage, codec);
      if (!this.#canvasVisible && isRecoveryPoint && !this.#videoSeekInProgress) {
        // Nothing decodes while the canvas is hidden, and a complete recovery point makes every
        // queued frame redundant: keep one GOP, not minutes of video, for the return.
        this.#pendingVideoDecodeQueue.clear();
      }
      const enqueueResult = this.#pendingVideoDecodeQueue.enqueue({
        value: { image, resizeWidth, onDecoded, seq, videoFrameType: h264Type },
        sizeInBytes: videoImage.data.byteLength,
        isRecoveryPoint,
      });
      if (enqueueResult.accepted) {
        this.#receivedImageSequenceNumber = seq;
      }
      if (enqueueResult.resetRequired) {
        this.#pendingVideoResetRequired = true;
        this.#videoDecodeEpoch++;
        this.#canReplayVideoGop = false;
      }
      return;
    }

    this.#receivedImageSequenceNumber = seq;
    this.#pendingImageDecode = { image, seq, resizeWidth, onDecoded };
    if (this.#canvasVisible && this.#activeImageDecodes < MAX_CONCURRENT_IMAGE_DECODES) {
      this.#activeImageDecodes++;
      void this.#drainPendingImageDecodes();
    }
  }

  async #drainPendingImageDecodes(): Promise<void> {
    try {
      while (!this.isDisposed() && this.#canvasVisible && this.#pendingImageDecode != undefined) {
        const pending = this.#pendingImageDecode;
        this.#pendingImageDecode = undefined;
        const videoDecodeEpoch = this.#videoDecodeEpoch;
        try {
          // Paint the active result even when another image is waiting. Dropping every active
          // result under sustained load would starve the display. Only waiting images coalesce.
          await this.#startDecode(
            pending.image,
            pending.seq,
            pending.resizeWidth,
            pending.onDecoded,
            { videoDecodeEpoch },
          );
        } catch (err) {
          // Even failure to create the error bitmap must not wedge the queue or reject unhandled.
          log.error(err);
        }
      }
    } finally {
      this.#activeImageDecodes--;
    }
  }

  #cachedCanonicalCodec(format: string): VideoCodec | undefined {
    if (this.#codecByFormat.has(format)) {
      return this.#codecByFormat.get(format);
    }

    const codec = canonicalVideoCodec(format);
    this.#codecByFormat.set(format, codec);
    return codec;
  }

  #resetCodecStateForFormatChange(
    nextCodec: VideoCodec | undefined,
    nextVideoFormat: string | undefined,
  ): void {
    this.#videoDecodeEpoch++;
    this.#pendingImageDecode = undefined;
    this.#codec = nextCodec;
    this.#videoFormat = nextVideoFormat;
    this.#videoSeekInProgress = false;
    this.#lastVideoPresentationTime = performance.now();
    this.#cachedVideoDecoderConfig = undefined;
    this.#videoFirstMessageTime = undefined;
    this.#lastVideoMessageTime = undefined;
    this.#lastQueuedVideoMessageTime = undefined;
    this.#waitingForVideoKeyframe = nextCodec != undefined;
    this.#canReplayVideoGop = false;
    this.#pendingVideoResetRequired = false;
    this.#pendingVideoDecodeQueue.clear();
    this.#videoFrameHistory.length = 0;
    this.#videoFrameHistoryBytes = 0;
    this.videoPlayer?.resetForSeek();
    if (this.videoPlayer instanceof MediaSourceVideoPlayer && nextCodec !== VideoCodec.H264) {
      this.videoPlayer.close();
      this.videoPlayer = undefined;
    }
  }

  /**
   * Start draining the pending video decode queue if it is non-empty and not already draining.
   *
   * Call this after all `setImage` calls for the current render frame have been made (i.e. from
   * the scene extension's `startFrame()` hook). At that point the queue contains the full batch of
   * frames for this frame, allowing short bursts to collapse to a final presentation. Sustained
   * live overload may publish intermediate progress; seek backfill still waits for its target.
   */
  public flushPendingDecodes(): void {
    if (
      this.#canvasVisible &&
      this.#pendingVideoDecodeQueue.getLength() > 0 &&
      this.#activeVideoDecode == undefined
    ) {
      this.#activeVideoDecode = this.#drainPendingVideoDecodes().finally(() => {
        this.#activeVideoDecode = undefined;
      });
    }
  }

  /**
   * Resolves once any in-flight video decode drain has fully settled (all queued frames decoded
   * and the latest painted). Used to gate the panel frame barrier on a seek so the cursor parks
   * on the target until the seek frame is rendered. Resolves immediately when nothing is decoding.
   */
  public async settleVideoDecodes(): Promise<void> {
    await this.#activeVideoDecode;
  }

  /**
   * Reset decoder state for an external seek and force keyframe-gated decode on next frames.
   */
  public resetVideoForSeek(): void {
    this.#videoDecodeEpoch++;
    this.#videoSeekInProgress = true;
    this.#pendingImageDecode = undefined;
    this.videoPlayer?.resetForSeek();
    this.#waitingForVideoKeyframe = true;
    this.#canReplayVideoGop = !this.#usesLiveMediaSource();
    this.#pendingVideoResetRequired = false;
    this.#pendingVideoDecodeQueue.clear();
    this.#lastQueuedVideoMessageTime = undefined;
  }

  async #drainPendingVideoDecodes(): Promise<void> {
    // A drain running when the canvas is hidden stops after its current frame.
    while (this.#canvasVisible && this.#pendingVideoDecodeQueue.getLength() > 0) {
      if (this.#pendingVideoResetRequired) {
        this.videoPlayer?.resetForSeek();
        this.#waitingForVideoKeyframe = true;
        this.#canReplayVideoGop = false;
        this.#pendingVideoResetRequired = false;
      }

      const pendingDecode = this.#pendingVideoDecodeQueue.shift();
      if (pendingDecode == undefined) {
        break;
      }
      // Preserve every reference frame. Decide whether to publish AFTER decoding,
      // using actual queued work rather than the received counter (which may include
      // duplicates). Live overload must not starve presentation indefinitely.
      const videoDecodeEpoch = this.#videoDecodeEpoch;

      await this.#startDecode(
        pendingDecode.image,
        pendingDecode.seq,
        pendingDecode.resizeWidth,
        pendingDecode.onDecoded,
        { videoFrame: true, videoDecodeEpoch, videoFrameType: pendingDecode.videoFrameType },
      );
    }
  }

  #shouldPresentVideoFrame(): boolean {
    const now = performance.now();
    const hasPendingFrames = this.#pendingVideoDecodeQueue.getLength() > 0;
    if (
      hasPendingFrames &&
      (this.#videoSeekInProgress ||
        now - this.#lastVideoPresentationTime < MAX_VIDEO_PRESENTATION_GAP_MS)
    ) {
      return false;
    }
    // Seek backfill remains atomic: only publish when the target has drained.
    // Outside a seek, allow periodic progress even if live input keeps arriving.
    this.#videoSeekInProgress = false;
    this.#lastVideoPresentationTime = now;
    return true;
  }

  async #startDecode(
    image: AnyImage,
    seq: number,
    resizeWidth?: number,
    onDecoded?: () => void,
    options?: DecodeOptions,
  ): Promise<void> {
    try {
      const result = await this.decodeImage(
        image,
        resizeWidth,
        options?.videoFrameType,
        options?.videoFrame === true &&
          this.renderer.liveImageStream === true &&
          (this.videoPlayer == undefined || this.#usesLiveMediaSource())
          ? (frame) => {
              void this.#presentLiveFrame(
                frame,
                seq,
                resizeWidth,
                onDecoded,
                options.videoDecodeEpoch,
              );
            }
          : undefined,
      );
      if (result != undefined) {
        this.#presentDecodedImage(
          result,
          seq,
          onDecoded,
          options?.videoDecodeEpoch,
          options?.videoFrame,
        );
      }
    } catch (err) {
      if (this.isDisposed() || this.#displayedImageSequenceNumber > seq) {
        return;
      }
      if (
        options?.videoDecodeEpoch != undefined &&
        options.videoDecodeEpoch !== this.#videoDecodeEpoch
      ) {
        return;
      }
      log.error(err);
      if (!this.#showingErrorImage) {
        await this.#setErrorImage(seq, onDecoded, options?.videoDecodeEpoch);
      }
      if (
        this.isDisposed() ||
        this.#displayedImageSequenceNumber > seq ||
        (options?.videoDecodeEpoch != undefined &&
          options.videoDecodeEpoch !== this.#videoDecodeEpoch)
      ) {
        return;
      }
      this.addError(
        DECODE_IMAGE_ERR_KEY,
        `Error decoding image: ${(err as Error).message}`,
      );
    }
  }

  async #presentLiveFrame(
    frame: VideoFrame,
    seq: number,
    resizeWidth: number | undefined,
    onDecoded: (() => void) | undefined,
    epoch: number | undefined,
  ): Promise<void> {
    if (
      !this.#canvasVisible ||
      this.isDisposed() ||
      epoch !== this.#videoDecodeEpoch
    ) {
      frame.close();
      return;
    }
    let result: PresentableImage = frame;
    try {
      if (resizeWidth != undefined && frame.displayWidth > resizeWidth) {
        if (this.#liveResizeInFlight) {
          frame.close();
          return;
        }
        this.#liveResizeInFlight = true;
        try {
          result = await createImageBitmapMaybeResized(frame, resizeWidth);
        } finally {
          this.#liveResizeInFlight = false;
        }
      }
      this.#presentDecodedImage(result, seq, onDecoded, epoch);
    } catch (error) {
      this.#discardSupersededResult(result);
      log.error(error);
    } finally {
      if (result !== frame) {
        frame.close();
      }
    }
  }

  #presentDecodedImage(
    image: PresentableImage,
    seq: number,
    onDecoded: (() => void) | undefined,
    epoch: number | undefined,
    batchVideo = false,
  ): void {
    if (
      this.isDisposed() ||
      (epoch != undefined && epoch !== this.#videoDecodeEpoch) ||
      this.#displayedImageSequenceNumber > seq
    ) {
      this.#discardSupersededResult(image);
      return;
    }
    const skipRender = batchVideo && !this.#shouldPresentVideoFrame();
    this.#displayedImageSequenceNumber = seq;
    this.#replaceDecodedImage(image);
    this.#textureNeedsUpdate = true;
    if (!skipRender) {
      this.update();
    }
    this.#showingErrorImage = false;
    onDecoded?.();
    this.removeError(DECODE_IMAGE_ERR_KEY);
    if (!skipRender) {
      this.renderer.queueAnimationFrame();
    }
  }

  async #setErrorImage(
    seq: number,
    onDecoded?: () => void,
    videoDecodeEpoch?: number,
  ): Promise<void> {
    const errorBitmap = await getErrorImage(64, 64);
    if (
      this.isDisposed() ||
      (videoDecodeEpoch != undefined && videoDecodeEpoch !== this.#videoDecodeEpoch)
    ) {
      this.#releaseImage(errorBitmap);
      return;
    }
    if (this.#displayedImageSequenceNumber > seq) {
      this.#releaseImage(errorBitmap);
      return;
    }
    this.#replaceDecodedImage(errorBitmap);
    this.#textureNeedsUpdate = true;
    this.update();
    this.#showingErrorImage = true;
    // call ondecoded to display the error image when calibration is None
    onDecoded?.();
    this.renderer.queueAnimationFrame();
  }

  #prepareIncomingVideoFrame(
    frameMsg: CompressedVideo,
    knownH264Type?: EncodedVideoFrame["type"],
  ): PreparedIncomingVideoFrame {
    const messageTime = toNanoSec(frameMsg.timestamp);
    if (
      this.#lastVideoMessageTime != undefined &&
      messageTime < this.#lastVideoMessageTime &&
      this.#lastVideoMessageTime - messageTime > VIDEO_TIMESTAMP_JITTER_NS
    ) {
      this.videoPlayer?.resetForSeek();
      this.#waitingForVideoKeyframe = true;
      this.#canReplayVideoGop = !this.#usesLiveMediaSource();
      this.#lastQueuedVideoMessageTime = messageTime;
      // Pre-seek leftovers in `#pendingVideoDecodeQueue` are dropped at enqueue time in
      // `setImage`; doing it again here would also wipe the GOP that `expandVideoSeekBackfill`
      // packs alongside this keyframe.
      // The cached frames newer than the new playback position are from the abandoned forward
      // portion of playback — they cannot participate in a GOP replay to a target at or before
      // `messageTime`. Drop them now so the cache footprint tracks the actual replay window
      // instead of waiting for the MAX_VIDEO_FRAME_HISTORY cap to evict them. The frames at or
      // before the seek target are still useful: `#decodeVideoGopToTarget` walks backward from
      // the target to find the keyframe that anchors the replay chain.
      if (this.#videoFirstMessageTime != undefined && this.#videoFrameHistory.length > 0) {
        const seekTargetMicros = Number((messageTime - this.#videoFirstMessageTime) / 1000n);
        let writeIndex = 0;
        let keptBytes = 0;
        for (const entry of this.#videoFrameHistory) {
          if (entry.timestampMicros <= seekTargetMicros) {
            this.#videoFrameHistory[writeIndex++] = entry;
            keptBytes += entry.frame.data.byteLength;
          }
        }
        this.#videoFrameHistory.length = writeIndex;
        this.#videoFrameHistoryBytes = keptBytes;
      }
    }
    this.#lastVideoMessageTime = messageTime;
    this.#videoFirstMessageTime ??= messageTime;

    const preparedFrame = prepareVideoFrame(frameMsg, undefined, this.#codec, knownH264Type);

    // Keyframes are the only frames that produce a decoder config; remember it for delta frames.
    if (preparedFrame.decoderConfig != undefined) {
      this.#cachedVideoDecoderConfig = preparedFrame.decoderConfig;
    }

    const timestampMicros = Number((messageTime - this.#videoFirstMessageTime) / 1000n);
    this.#rememberVideoFrame(frameMsg, preparedFrame, timestampMicros);

    return { preparedFrame, messageTime, timestampMicros };
  }

  #rememberVideoFrame(
    frame: CompressedVideo,
    preparedFrame: PreparedVideoFrame,
    timestampMicros: number,
  ): void {
    if (
      !videoCodecNeedsKeyframeReplay(this.#codec) ||
      this.#usesLiveMediaSource()
    ) {
      return;
    }
    const isRecoveryPoint =
      this.#codec != undefined && isCompleteVideoRecoveryPoint(frame, this.#codec);
    // A delta without a retained recovery anchor can never participate in a seek replay.
    if (this.#videoFrameHistory.length === 0 && !isRecoveryPoint) {
      return;
    }
    // Avoid allocating a copy which can never fit. Losing any frame invalidates the remainder of
    // this GOP for replay, so wait for the next complete recovery point.
    if (frame.data.byteLength > MAX_VIDEO_FRAME_HISTORY_BYTES) {
      this.#videoFrameHistory.length = 0;
      this.#videoFrameHistoryBytes = 0;
      return;
    }

    const existingIndex = this.#videoFrameHistory.findIndex(
      (entry) => entry.timestampMicros === timestampMicros,
    );
    const historyEntry: VideoFrameHistoryEntry = {
      frame: { ...frame, data: frame.data.slice() },
      type: isRecoveryPoint ? "key" : "delta",
      decoderConfig: isRecoveryPoint ? preparedFrame.decoderConfig : undefined,
      timestampMicros,
    };
    if (existingIndex >= 0) {
      this.#videoFrameHistoryBytes +=
        historyEntry.frame.data.byteLength -
        this.#videoFrameHistory[existingIndex]!.frame.data.byteLength;
      this.#videoFrameHistory[existingIndex] = historyEntry;
    } else {
      this.#videoFrameHistory.push(historyEntry);
      this.#videoFrameHistoryBytes += historyEntry.frame.data.byteLength;
    }
    this.#trimVideoFrameHistory();
  }

  #trimVideoFrameHistory(): void {
    while (
      this.#videoFrameHistory.length > MAX_VIDEO_FRAME_HISTORY ||
      this.#videoFrameHistoryBytes > MAX_VIDEO_FRAME_HISTORY_BYTES
    ) {
      const nextRecoveryIndex = this.#videoFrameHistory.findIndex(
        (entry, index) => index > 0 && entry.type === "key",
      );
      if (nextRecoveryIndex < 0) {
        // The current GOP itself exceeds a hard limit. A mid-GOP suffix is useless for replay.
        this.#videoFrameHistory.length = 0;
        this.#videoFrameHistoryBytes = 0;
        return;
      }
      const evicted = this.#videoFrameHistory.splice(0, nextRecoveryIndex);
      for (const entry of evicted) {
        this.#videoFrameHistoryBytes -= entry.frame.data.byteLength;
      }
    }

    // A same-timestamp replacement can turn the current anchor into a delta without changing the
    // total size. Realign to the next complete recovery point rather than retaining an orphan GOP.
    if (this.#videoFrameHistory[0]?.type !== "key") {
      const firstRecoveryIndex = this.#videoFrameHistory.findIndex((entry) => entry.type === "key");
      if (firstRecoveryIndex < 0) {
        this.#videoFrameHistory.length = 0;
        this.#videoFrameHistoryBytes = 0;
      } else {
        const evicted = this.#videoFrameHistory.splice(0, firstRecoveryIndex);
        for (const entry of evicted) {
          this.#videoFrameHistoryBytes -= entry.frame.data.byteLength;
        }
      }
    }
  }

  #gopForTargetFrame(targetTimestampMicros: number): VideoFrameHistoryEntry[] | undefined {
    const targetIndex = this.#videoFrameHistory.findIndex(
      (entry) => entry.timestampMicros === targetTimestampMicros,
    );
    if (targetIndex < 0) {
      return undefined;
    }
    for (let index = targetIndex; index >= 0; index--) {
      const entry = this.#videoFrameHistory[index];
      if (entry?.type === "key") {
        return this.#videoFrameHistory.slice(index, targetIndex + 1);
      }
    }
    return undefined;
  }

  protected handleVideoPlayerError(err: Error): void {
    this.#waitingForVideoKeyframe = true;
    this.#canReplayVideoGop = false;
    this.videoPlayer?.resetForSeek();
    this.#pendingVideoResetRequired = false;
    this.#pendingVideoDecodeQueue.clear({ awaitRecovery: true });
    // The cached GOP cannot be replayed after a player error: the prior decoder state is gone,
    // and re-feeding the same chain will hit the same failure. Clear the history so the next
    // keyframe starts a fresh cache instead of accumulating on top of poisoned entries.
    this.#videoFrameHistory.length = 0;
    this.#videoFrameHistoryBytes = 0;
    log.error(err);
    this.addError(DECODE_IMAGE_ERR_KEY, `Error decoding video: ${err.message}`);
  }

  async #decodeVideoGopToTarget(
    targetFrame: CompressedVideo,
    resizeWidth?: number,
  ): Promise<ImageBitmap | undefined> {
    if (!this.videoPlayer || this.#videoFirstMessageTime == undefined) {
      return undefined;
    }
    const targetTimestampMicros = Number(
      (toNanoSec(targetFrame.timestamp) - this.#videoFirstMessageTime) / 1000n,
    );
    const gop = this.#gopForTargetFrame(targetTimestampMicros);
    if (gop == undefined || gop.length === 0) {
      return undefined;
    }
    const decoderConfig = gop[0]?.decoderConfig ?? this.#cachedVideoDecoderConfig;
    if (decoderConfig == undefined) {
      return undefined;
    }

    this.videoPlayer.resetForSeek();
    await this.videoPlayer.init(decoderConfig);
    const result = await this.videoPlayer.decodeFrames(
      gop.map((entry): EncodedVideoFrame => {
        const preparedFrame = prepareVideoFrame(entry.frame, undefined, this.#codec);
        return {
          data: preparedFrame.data,
          timestampMicros: entry.timestampMicros,
          type: entry.type,
        };
      }),
    );

    if (result.type !== "target") {
      if ("frame" in result) {
        closeGraphicResource(result.frame);
      }
      return undefined;
    }

    try {
      const imageBitmap = await createImageBitmapMaybeResized(result.frame, resizeWidth);
      // The renderable releases the old bitmap after rebinding its texture.
      this.videoPlayer.lastImageBitmap = imageBitmap;
      this.#waitingForVideoKeyframe = false;
      this.#canReplayVideoGop = false;
      return imageBitmap;
    } finally {
      closeGraphicResource(result.frame);
    }
  }

  /**
   * @param videoFrameType H.264 frame type already classified from this message by `setImage`,
   *   so its payload is not scanned for an IDR again.
   */
  protected async decodeImage(
    image: AnyImage,
    resizeWidth?: number,
    videoFrameType?: EncodedVideoFrame["type"],
    onLiveFrame?: (frame: VideoFrame) => void,
  ): Promise<PresentableImage | undefined> {
    if ("format" in image) {
      if (this.#codec == undefined) {
        return await decodeCompressedImageToBitmap(image, resizeWidth);
      } else {
        const frameMsg = image as CompressedVideo;

        if (frameMsg.data.byteLength === 0) {
          const error = "Empty video frame";
          log.error(error);
          // show last frame instead of error image if available
          if (this.videoPlayer?.lastImageBitmap) {
            return this.videoPlayer.lastImageBitmap;
          }
          // show black image instead of error image
          return await this.#keyframeWaitImage(this.videoPlayer, resizeWidth);
        }

        if (!this.videoPlayer) {
          if (VideoPlayer.IsSupported()) {
            this.videoPlayer = new VideoPlayer();
          } else if (this.#codec === VideoCodec.H264 && MediaSourceVideoPlayer.IsSupported()) {
            this.videoPlayer = new MediaSourceVideoPlayer();
          } else {
            throw new Error("WebCodecs VideoDecoder is not available in this browser");
          }
          this.videoPlayer.on("error", (err) => {
            this.handleVideoPlayerError(err);
          });
          this.videoPlayer.on("warn", (msg) => {
            log.warn(msg);
          });
        }

        const videoPlayer = this.videoPlayer;
        const { preparedFrame, timestampMicros } =
          this.#prepareIncomingVideoFrame(frameMsg, videoFrameType);

        if (
          preparedFrame.status === PreparedVideoFrameStatus.UnsupportedBFrame
        ) {
          return (
            videoPlayer.lastImageBitmap ?? (await this.#keyframeWaitImage(videoPlayer, resizeWidth))
          );
        }
        if (this.#waitingForVideoKeyframe && preparedFrame.type !== "key") {
          const replayBitmap = this.#canReplayVideoGop
            ? await this.#decodeVideoGopToTarget(frameMsg, resizeWidth)
            : undefined;
          return replayBitmap ?? (await this.#keyframeWaitImage(videoPlayer, resizeWidth));
        }

        // Initialize the video player if needed
        if (!videoPlayer.isInitialized() || this.#waitingForVideoKeyframe) {
          const decoderConfig = preparedFrame.decoderConfig ?? this.#cachedVideoDecoderConfig;
          if (decoderConfig != undefined) {
            if (preparedFrame.type !== "key") {
              const replayBitmap = this.#canReplayVideoGop
                ? await this.#decodeVideoGopToTarget(frameMsg, resizeWidth)
                : undefined;
              return replayBitmap ?? (await this.#keyframeWaitImage(videoPlayer, resizeWidth));
            }
            await videoPlayer.init(decoderConfig);
            this.#waitingForVideoKeyframe = false;
            this.#canReplayVideoGop = false;
          } else {
            const detail = preparedFrame.diagnostics ?? "no decoder configuration available";
            throw new Error(`Waiting for keyframe (${detail})`);
          }
        }

        assert(
          this.#videoFirstMessageTime != undefined,
          "firstMessageTime must be set",
        );

        if (onLiveFrame && videoPlayer instanceof MediaSourceVideoPlayer) {
          await videoPlayer.appendLive(
            {
              data: preparedFrame.data,
              type: preparedFrame.type,
              timestampMicros,
            },
            onLiveFrame,
          );
          return undefined;
        }

        return await decodeCompressedVideoToBitmap(
          frameMsg,
          preparedFrame,
          videoPlayer,
          this.#videoFirstMessageTime,
          resizeWidth,
          { retainPreviousBitmap: true, presentVideoFrame: true },
        );
      }
    }
    return await (this.decoder ??= new WorkerImageDecoder()).decode(image, this.userData.settings);
  }

  public update(): void {
    if (this.isDisposed() || this.#isUpdating) {
      return;
    }
    this.#isUpdating = true;

    try {
      if (this.#textureNeedsUpdate && this.#decodedImage) {
        this.#updateTexture();
        this.#textureNeedsUpdate = false;
      }

      if (this.userData.image) {
        this.updateHeaderInfo();
      }

      if (this.#geometryNeedsUpdate && this.userData.cameraModel) {
        this.#rebuildGeometry();
        this.#geometryNeedsUpdate = false;
      }

      if (this.#materialNeedsUpdate) {
        this.#updateMaterial();
        this.#materialNeedsUpdate = false;
      }

      if (
        this.#meshNeedsUpdate &&
        this.userData.texture &&
        this.userData.geometry &&
        this.userData.material
      ) {
        this.#updateMesh();
        this.#meshNeedsUpdate = false;
      }
    } finally {
      // A transient upload/model/header failure must not permanently latch the
      // reentrancy guard and leave every later frame frozen.
      this.#isUpdating = false;
    }
  }

  #rebuildGeometry() {
    assert(this.userData.cameraModel, "Camera model must be set before geometry can be updated");
    // Dispose of the current geometry if the settings have changed
    this.userData.geometry?.dispose();
    this.userData.geometry = undefined;
    const geometry = createGeometry(this.userData.cameraModel, this.userData.settings);
    this.userData.geometry = geometry;
    this.#meshNeedsUpdate = true;
  }

  #releaseImage(image: ClosableImage): void {
    if (this.videoPlayer?.lastImageBitmap === image) {
      this.videoPlayer.lastImageBitmap = undefined;
    }
    if (this.#keyframeWaitBitmap === image) {
      this.#keyframeWaitBitmap = undefined;
    }
    closeGraphicResource(image);
  }

  /**
   * Drop a result that lost to a newer frame or decode epoch. A decode may hand back a bitmap that
   * is still presented (the player's last bitmap, or the shared keyframe-wait frame); only close
   * results nothing else references.
   */
  #discardSupersededResult(result: PresentableImage): void {
    if (
      isClosableImage(result) &&
      result !== this.#decodedImage &&
      result !== this.userData.texture?.image &&
      result !== this.#keyframeWaitBitmap
    ) {
      this.#releaseImage(result);
    }
  }

  /**
   * The black frame shown while video waits for its next keyframe. Every delta frame of the wait
   * used to allocate, convert and upload a fresh coded-size frame (33 MB at 4K) — during overload
   * recovery, when the main thread can least afford it. Reuse one frame of the same size until a
   * decoded picture replaces it; `#releaseImage` forgets it once it is closed.
   */
  async #keyframeWaitImage(
    videoPlayer: VideoPlayer | MediaSourceVideoPlayer | undefined,
    resizeWidth?: number,
  ): Promise<ImageBitmap> {
    // Same dimensions as `emptyVideoFrame`, so camera fallback models and textures are unchanged.
    const fallbackWidth = resizeWidth ?? 32;
    const size = videoPlayer?.codedSize() ?? { width: fallbackWidth, height: fallbackWidth };
    const cached = this.#keyframeWaitBitmap;
    if (cached?.width === size.width && cached.height === size.height) {
      return cached;
    }
    const bitmap = await emptyVideoFrame(videoPlayer, resizeWidth);
    const previous = this.#keyframeWaitBitmap;
    this.#keyframeWaitBitmap = bitmap;
    if (previous != undefined) {
      // Still presented frames are released when their texture is replaced.
      this.#discardSupersededResult(previous);
    }
    return bitmap;
  }

  #replaceDecodedImage(image: PresentableImage): void {
    const previous = this.#decodedImage;
    this.#decodedImage = image;
    // Intermediate catch-up frames may never have been attached to a texture.
    // Release them here, but keep the presented image alive until texture swap.
    if (
      isClosableImage(previous) &&
      previous !== image &&
      previous !== this.userData.texture?.image
    ) {
      this.#releaseImage(previous);
    }
  }

  #updateTexture(): void {
    assert(
      this.#decodedImage,
      "Decoded image must be set before texture can be updated or created",
    );
    const decodedImage = this.#decodedImage;
    const previousTexture = this.userData.texture;
    if (isVideoFrame(decodedImage)) {
      // The decoder's frame is uploaded as is: no ImageBitmap copy between decode and texture.
      const videoTexture = this.userData.texture;
      if (
        videoTexture instanceof VideoFrameTexture &&
        sameImageSize(videoTexture.currentFrame(), decodedImage)
      ) {
        if (videoTexture.currentFrame() !== decodedImage) {
          const previousFrame = videoTexture.currentFrame();
          videoTexture.image = decodedImage;
          videoTexture.needsUpdate = true;
          this.#releaseImage(previousFrame);
        }
      } else {
        this.#replaceTexture(new VideoFrameTexture(decodedImage));
      }
    } else if (decodedImage instanceof ImageBitmap) {
      const canvasTexture = this.userData.texture;
      if (
        canvasTexture == undefined ||
        // instanceof check allows us to switch from a raw image (DataTexture) to a compressed image (CanvasTexture)
        !(canvasTexture instanceof THREE.CanvasTexture) ||
        !bitmapDimensionsEqual(decodedImage, canvasTexture.image as ImageBitmap | undefined)
      ) {
        this.#replaceTexture(createCanvasTexture(decodedImage));
      } else if (canvasTexture.image !== decodedImage) {
        // An ImageBitmap is immutable, so re-presenting the attached one (the player's last
        // frame after a decode gap, the shared keyframe-wait frame) needs no second upload.
        const previousImage = canvasTexture.image as ImageBitmap | undefined;
        canvasTexture.image = decodedImage;
        canvasTexture.needsUpdate = true;
        if (previousImage != undefined) {
          this.#releaseImage(previousImage);
        }
      }
    } else {
      const dataTexture = this.userData.texture;
      if (
        dataTexture == undefined ||
        // instanceof check allows us to switch from a compressed image (CanvasTexture) to a raw image (DataTexture)
        !(dataTexture instanceof THREE.DataTexture) ||
        dataTexture.image.width !== decodedImage.width ||
        dataTexture.image.height !== decodedImage.height
      ) {
        this.#replaceTexture(createDataTexture(decodedImage));
      } else {
        dataTexture.image = decodedImage;
        dataTexture.needsUpdate = true;
      }
    }
    // Uploading pixels to the same texture does not change the material. Only
    // a new texture reference (format/dimensions) needs its sampler rebound.
    this.#materialNeedsUpdate ||= this.userData.texture !== previousTexture;
  }

  /** Swap in a texture of another kind or size, releasing the previous one and its image. */
  #replaceTexture(texture: THREE.Texture): void {
    const previousImage: unknown = this.userData.texture?.image;
    if (isClosableImage(previousImage) && previousImage !== texture.image) {
      this.#releaseImage(previousImage);
    }
    this.userData.texture?.dispose();
    this.userData.texture = texture;
  }

  #updateMaterial(): void {
    if (!this.userData.material) {
      this.#initMaterial();
      this.#meshNeedsUpdate = true;
    }
    const material = this.userData.material!;

    const texture = this.userData.texture;
    if (texture) {
      material.uniforms.map!.value = texture;
    }

    tempColor = stringToRgba(tempColor, this.userData.settings.color);
    const transparent = tempColor.a < 1;
    const color = material.uniforms.color!.value as THREE.Color;
    color.setRGB(tempColor.r, tempColor.g, tempColor.b);
    const { brightness, contrast } = this.userData.settings;
    material.uniforms.brightness!.value = clampBrightness(brightness);
    material.uniforms.contrast!.value = clampContrast(contrast);
    material.uniforms.opacity!.value = tempColor.a;
    material.opacity = tempColor.a;
    if (material.transparent !== transparent) {
      material.transparent = transparent;
      material.needsUpdate = true;
    }
    material.depthWrite = !transparent;

    if (this.#renderBehindScene) {
      material.depthWrite = false;
      material.depthTest = false;
    } else {
      material.depthTest = true;
    }

    // ShaderMaterial uniforms update at render time; pixel/brightness changes
    // do not require shader program revalidation or new uniform objects.
  }

  #initMaterial(): void {
    stringToRgba(tempColor, this.userData.settings.color);
    const transparent = tempColor.a < 1;
    const color = new THREE.Color(tempColor.r, tempColor.g, tempColor.b);
    const { brightness, contrast } = this.userData.settings;
    const uniforms = {
      map: { value: this.userData.texture },
      color: { value: color },
      opacity: { value: tempColor.a },
      brightness: { value: clampBrightness(brightness) },
      contrast: { value: clampContrast(contrast) },
    };
    this.userData.material = new THREE.ShaderMaterial({
      name: `${this.userData.topic}:Material`,
      uniforms,
      side: THREE.DoubleSide,
      opacity: tempColor.a,
      transparent,
      depthWrite: !transparent,
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
    });
  }

  #updateMesh(): void {
    assert(this.userData.geometry, "Geometry must be set before mesh can be updated or created");
    assert(this.userData.material, "Material must be set before mesh can be updated or created");
    if (!this.userData.mesh) {
      this.userData.mesh = new THREE.Mesh(this.userData.geometry, this.userData.material);
      this.add(this.userData.mesh);
    } else {
      this.userData.mesh.geometry = this.userData.geometry;
      this.userData.mesh.material = this.userData.material;
    }

    if (!this.#renderBehindScene) {
      this.userData.mesh.renderOrder = 0;
      return;
    }

    this.userData.mesh.renderOrder = -1 * Number.MAX_SAFE_INTEGER;
  }

  protected addError(key: string, message: string): void {
    if (this.isDisposed()) {
      return;
    }
    // must account for if the renderable is part of `ImageMode` or `Images` scene extension
    this.renderer.settings.errors.add(IMAGE_TOPIC_PATH, key, message);
    this.renderer.settings.errors.addToTopic(this.userData.topic, key, message);
  }

  protected removeError(key: string): void {
    this.renderer.settings.errors.remove(IMAGE_TOPIC_PATH, key);
    this.renderer.settings.errors.removeFromTopic(this.userData.topic, key);
  }
}

let tempColor = { r: 0, g: 0, b: 0, a: 0 };

function createCanvasTexture(bitmap: ImageBitmap): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(
    bitmap,
    THREE.UVMapping,
    THREE.ClampToEdgeWrapping,
    THREE.ClampToEdgeWrapping,
    THREE.NearestFilter,
    THREE.LinearFilter,
    THREE.RGBAFormat,
    THREE.UnsignedByteType,
  );
  texture.generateMipmaps = false;
  // Color space needs to be set to LinearSRGBColorSpace for correct color rendering on custom Shader
  texture.colorSpace = THREE.LinearSRGBColorSpace;
  return texture;
}

function createDataTexture(imageData: ImageData): THREE.DataTexture {
  const dataTexture = new THREE.DataTexture(
    imageData.data,
    imageData.width,
    imageData.height,
    THREE.RGBAFormat,
    THREE.UnsignedByteType,
    THREE.UVMapping,
    THREE.ClampToEdgeWrapping,
    THREE.ClampToEdgeWrapping,
    THREE.NearestFilter,
    THREE.LinearFilter,
    1,
    // Color space needs to be set to LinearSRGBColorSpace for correct color rendering on custom Shader
    THREE.LinearSRGBColorSpace,
  );
  dataTexture.needsUpdate = true; // ensure initial image data is displayed
  return dataTexture;
}

function createGeometry(
  cameraModel: ICameraModel,
  settings: ImageRenderableSettings,
): THREE.PlaneGeometry {
  const WIDTH_SEGMENTS = 100;
  const HEIGHT_SEGMENTS = 100;

  const width = cameraModel.width;
  const height = cameraModel.height;
  const geometry = new THREE.PlaneGeometry(1, 1, WIDTH_SEGMENTS, HEIGHT_SEGMENTS);

  const gridX1 = WIDTH_SEGMENTS + 1;
  const gridY1 = HEIGHT_SEGMENTS + 1;
  const size = gridX1 * gridY1;

  const segmentWidth = width / WIDTH_SEGMENTS;
  const segmentHeight = height / HEIGHT_SEGMENTS;

  // Use a slight offset to avoid z-fighting with the CameraInfo wireframe
  const EPS = 1e-3;

  // Rebuild the position buffer for the plane by iterating through the grid and
  // projecting each pixel space x/y coordinate into a 3D ray and casting out by
  // the user-configured distance setting. UV coordinates are rebuilt so the
  // image is not vertically flipped
  const pixel = { x: 0, y: 0 };
  const p = { x: 0, y: 0, z: 0 };
  const vertices = new Float32Array(size * 3);
  const uvs = new Float32Array(size * 2);
  for (let iy = 0; iy < gridY1; iy++) {
    for (let ix = 0; ix < gridX1; ix++) {
      const vOffset = (iy * gridX1 + ix) * 3;
      const uvOffset = (iy * gridX1 + ix) * 2;

      pixel.x = ix * segmentWidth;
      pixel.y = iy * segmentHeight;
      projectPixel(p, pixel, cameraModel, settings);

      vertices[vOffset + 0] = p.x;
      vertices[vOffset + 1] = p.y;
      vertices[vOffset + 2] = p.z - EPS;

      uvs[uvOffset + 0] = ix / WIDTH_SEGMENTS;
      uvs[uvOffset + 1] = iy / HEIGHT_SEGMENTS;
    }
  }

  geometry.setAttribute("position", new THREE.BufferAttribute(vertices, 3));
  geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geometry.attributes.position!.needsUpdate = true;
  geometry.attributes.uv!.needsUpdate = true;

  return geometry;
}

const bitmapDimensionsEqual = (a?: ImageBitmap, b?: ImageBitmap) =>
  a?.width === b?.width && a?.height === b?.height;

function sameImageSize(a: PresentableImage, b: PresentableImage): boolean {
  const sizeA = presentableImageSize(a);
  const sizeB = presentableImageSize(b);
  return sizeA.width === sizeB.width && sizeA.height === sizeB.height;
}

async function getErrorImage(width: number, height: number): Promise<ImageBitmap> {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw Error("Could not instantiate 2D canvas context");
  }

  canvas.width = width;
  canvas.height = height;

  // Draw outline
  ctx.strokeStyle = "red";
  ctx.lineWidth = 2;
  ctx.strokeRect(0, 0, width, height);

  // Draw X
  ctx.strokeStyle = "red";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(width, height);
  ctx.moveTo(width, 0);
  ctx.lineTo(0, height);
  ctx.stroke();

  // Get the updated image data
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const bitmap = await createImageBitmapMaybeResized(imageData, width);

  return bitmap;
}
