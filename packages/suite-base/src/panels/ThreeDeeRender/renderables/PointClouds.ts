// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import { NumericType, PackedElementField, PointCloud } from "@foxglove/schemas";
import * as _ from "lodash-es";
import * as THREE from "three";

import { Time, toNanoSec } from "@lichtblick/rostime";
import { SettingsTreeAction, MessageEvent } from "@lichtblick/suite";
import { DynamicBufferGeometry } from "@lichtblick/suite-base/panels/ThreeDeeRender/DynamicBufferGeometry";
import {
  createGeometry,
  createInstancePickingMaterial,
  createPickingMaterial,
  DEFAULT_POINT_SETTINGS,
  LayerSettingsPointExtension,
  pointSettingsNode,
  pointCloudMaterial,
  pointCloudColorEncoding,
  POINT_CLOUD_REQUIRED_FIELDS,
  RenderObjectHistory,
  PointsRenderable,
} from "@lichtblick/suite-base/panels/ThreeDeeRender/renderables/pointExtensionUtils";
import type { RosObject, RosValue } from "@lichtblick/suite-base/players/types";

import {
  autoSelectColorSettings,
  colorHasTransparency,
  getColorConverter,
  colorFieldComputedPrefix,
} from "./colorMode";
import type { AnyRendererSubscription, IRenderer } from "../IRenderer";
import { BaseUserData, Renderable } from "../Renderable";
import { PartialMessage, PartialMessageEvent, SceneExtension } from "../SceneExtension";
import { SettingsTreeEntry, SettingsTreeNodeWithActionHandler } from "../SettingsManager";
import { POINTCLOUD_DATATYPES as FOXGLOVE_POINTCLOUD_DATATYPES } from "../foxglove";
import {
  normalizeByteArray,
  normalizeHeader,
  normalizeTime,
  normalizePose,
  numericTypeToPointFieldType,
} from "../normalizeMessages";
import {
  PointCloud2,
  POINTCLOUD_DATATYPES as ROS_POINTCLOUD_DATATYPES,
  PointField,
  PointFieldType,
} from "../ros";
import { topicIsConvertibleToSchema } from "../topicIsConvertibleToSchema";
import { makePose, Pose } from "../transforms";
import { FieldReader, getReader, isSupportedField } from "./pointClouds/fieldReaders";

type PointCloudFieldReaders = {
  xReader: FieldReader;
  yReader: FieldReader;
  zReader: FieldReader;
  packedColorReader: FieldReader;
  redReader: FieldReader;
  greenReader: FieldReader;
  blueReader: FieldReader;
  alphaReader: FieldReader;
};

/**
 * Message layout descriptor for the fused decode in `#updatePointCloudBuffers`,
 * see `getPointCloudFastPath` for the gating conditions.
 */
type PointCloudFastPath =
  | { colorMode: "flat"; xyzOffset: number }
  | { colorMode: "rgb" | "rgba" | "colormap" | "gradient"; xyzOffset: number; colorOffset: number };

type LayerSettingsPointClouds = LayerSettingsPointExtension & {
  stixelsEnabled: boolean;
  colorFieldComputed: "distance" | undefined;
};

const DEFAULT_SETTINGS = {
  ...DEFAULT_POINT_SETTINGS,
  stixelsEnabled: false,
  colorFieldComputed: undefined,
};

type PointCloudHistoryUserData = BaseUserData & {
  settings: LayerSettingsPointClouds;
  topic: string;
  latestPointCloud: PointCloud | PointCloud2;
  latestOriginalMessage: Record<string, RosValue> | undefined;
  material: THREE.PointsMaterial;
  pickingMaterial: THREE.ShaderMaterial;
  instancePickingMaterial: THREE.ShaderMaterial;
  stixelMaterial: THREE.LineBasicMaterial;
};

const NEEDS_MIN_MAX = ["gradient", "colormap"];

const ALL_POINTCLOUD_DATATYPES = new Set<string>([
  ...FOXGLOVE_POINTCLOUD_DATATYPES,
  ...ROS_POINTCLOUD_DATATYPES,
]);

const INVALID_POINTCLOUD = "INVALID_POINTCLOUD";

const tempColor = { r: 0, g: 0, b: 0, a: 0 };
const tempMinMaxColor: THREE.Vector2Tuple = [0, 0];
const tempFieldReaders: PointCloudFieldReaders = {
  xReader: zeroReader,
  yReader: zeroReader,
  zReader: zeroReader,
  packedColorReader: zeroReader,
  redReader: zeroReader,
  greenReader: zeroReader,
  blueReader: zeroReader,
  alphaReader: zeroReader,
};

type PointCloudUserData = BaseUserData & {
  pointCloud: PointCloud | PointCloud2;
  originalMessage: Record<string, RosValue> | undefined;
};

class PointCloudRenderable extends PointsRenderable<PointCloudUserData> {
  public override details(): Record<string, RosValue> {
    return this.userData.originalMessage ?? {};
  }

  public override instanceDetails(instanceId: number): Record<string, RosValue> | undefined {
    const pointCloud = this.userData.pointCloud;
    const data = pointCloud.data;
    const stride = getStride(pointCloud);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const pointStep = getStride(pointCloud);
    const details: Record<string, RosValue> = {};

    for (const field of pointCloud.fields) {
      const pointOffset = instanceId * pointStep;
      const reader = getReader(field, stride);
      if (reader) {
        details[field.name] = reader(view, pointOffset);
      }
    }

    return details;
  }
}

export class PointCloudHistoryRenderable extends Renderable<PointCloudHistoryUserData> {
  public override pickable = false; // Picking happens on child renderables
  #pointsHistory: RenderObjectHistory<PointCloudRenderable>;
  #stixelsHistory: RenderObjectHistory<StixelsRenderable>;

  public constructor(topic: string, renderer: IRenderer, userData: PointCloudHistoryUserData) {
    super(topic, renderer, userData);

    const isDecay = userData.settings.decayTime > 0;
    const geometry = createGeometry(
      topic,
      isDecay ? THREE.StaticDrawUsage : THREE.DynamicDrawUsage,
    );

    const points = new PointCloudRenderable(
      topic,
      {
        receiveTime: -1n, // unused
        messageTime: -1n, // unused
        frameId: "", //unused
        pose: getPose(userData.latestPointCloud),
        settingsPath: [], //unused
        settings: { visible: true }, //unused
        topic,
        pointCloud: userData.latestPointCloud,
        originalMessage: userData.latestOriginalMessage,
      },
      geometry,
      userData.material,
      userData.pickingMaterial,
      userData.instancePickingMaterial,
    );
    this.#pointsHistory = new RenderObjectHistory({
      initial: {
        messageTime: userData.messageTime,
        receiveTime: userData.receiveTime,
        renderable: points,
      },
      parentRenderable: this,
      renderer,
    });
    this.add(points);

    const stixelGeometry = createStixelGeometry(
      topic,
      isDecay ? THREE.StaticDrawUsage : THREE.DynamicDrawUsage,
    );
    const stixels = new StixelsRenderable(
      topic,
      {
        receiveTime: -1n, // unused
        messageTime: -1n, // unused
        frameId: "", //unused
        pose: getPose(userData.latestPointCloud),
        settingsPath: [], //unused
        settings: { visible: true }, //unused
        topic,
      },
      stixelGeometry,
      userData.stixelMaterial,
    );
    this.#stixelsHistory = new RenderObjectHistory({
      initial: {
        messageTime: userData.messageTime,
        receiveTime: userData.receiveTime,
        renderable: stixels,
      },
      parentRenderable: this,
      renderer,
    });

    this.add(stixels);
  }

  public override dispose(): void {
    this.userData.latestOriginalMessage = undefined;
    this.userData.material.dispose();
    this.userData.pickingMaterial.dispose();
    this.userData.instancePickingMaterial.dispose();
    this.userData.stixelMaterial.dispose();
    this.#pointsHistory.dispose();
    this.#stixelsHistory.dispose();
    super.dispose();
  }

  public updatePointCloud(
    this: PointCloudHistoryRenderable,
    pointCloud: PointCloud | PointCloud2,
    originalMessage: RosObject | undefined,
    settings: LayerSettingsPointClouds,
    receiveTime: bigint,
  ): void {
    const messageTime = toNanoSec(getTimestamp(pointCloud));
    this.userData.receiveTime = receiveTime;
    this.userData.messageTime = messageTime;
    this.userData.frameId = this.renderer.normalizeFrameId(getFrameId(pointCloud));
    this.userData.latestPointCloud = pointCloud;
    this.userData.latestOriginalMessage = originalMessage;

    const prevSettings = this.userData.settings;
    const prevIsDecay = prevSettings.decayTime > 0;
    this.userData.settings = settings;

    let material = this.userData.material;
    let stixelMaterial = this.userData.stixelMaterial;
    const needsRebuild =
      colorHasTransparency(settings) !== material.transparent ||
      pointCloudColorEncoding(settings) !== pointCloudColorEncoding(prevSettings) ||
      settings.pointShape !== prevSettings.pointShape ||
      settings.pointSizeMode !== prevSettings.pointSizeMode;

    const pointsHistory = this.#pointsHistory;
    const stixelsHistory = this.#stixelsHistory;
    if (needsRebuild) {
      material.dispose();
      material = pointCloudMaterial(settings);
      this.userData.material = material;
      pointsHistory.forEach((entry) => {
        entry.renderable.updateMaterial(material);
      });

      stixelMaterial.dispose();
      stixelMaterial = createStixelMaterial(settings);
      this.userData.stixelMaterial = stixelMaterial;
      stixelsHistory.forEach((entry) => {
        entry.renderable.updateMaterial(stixelMaterial);
      });
    } else {
      material.size = settings.pointSize;
    }

    if (settings.colorField === colorFieldComputedPrefix + "distance") {
      settings.colorFieldComputed = "distance";
    }

    const stixelsEnabledChanged = prevSettings.stixelsEnabled !== settings.stixelsEnabled;
    // when stixels are switched off we can clear its history
    if (!settings.stixelsEnabled && stixelsEnabledChanged) {
      stixelsHistory.clearHistory();
    }

    // Invalid point cloud checks
    if (!this.#validatePointCloud(pointCloud)) {
      return;
    }

    // Parse the fields and create typed readers for x/y/z and color
    if (!this.#getPointCloudFieldReaders(tempFieldReaders, pointCloud, settings)) {
      return;
    }

    const latestPointsEntry = pointsHistory.latest();
    latestPointsEntry.receiveTime = receiveTime;
    latestPointsEntry.messageTime = messageTime;
    latestPointsEntry.renderable.userData.pose = getPose(pointCloud);
    latestPointsEntry.renderable.userData.pointCloud = pointCloud;
    latestPointsEntry.renderable.userData.originalMessage = originalMessage;

    const pointCount = Math.trunc(pointCloud.data.length / getStride(pointCloud));
    const latestPoints = latestPointsEntry.renderable;
    latestPointsEntry.renderable.geometry.resize(pointCount);
    const positionAttribute = latestPoints.geometry.attributes.position!;
    const colorAttribute = latestPoints.geometry.attributes.color!;

    const latestStixelEntry = stixelsHistory.latest();

    const isDecay = settings.decayTime > 0;
    if (!isDecay && prevIsDecay !== isDecay) {
      latestPointsEntry.renderable.geometry.setUsage(THREE.DynamicDrawUsage);
      latestStixelEntry.renderable.geometry.setUsage(THREE.DynamicDrawUsage);
    }

    latestStixelEntry.receiveTime = receiveTime;
    latestStixelEntry.messageTime = messageTime;
    latestStixelEntry.renderable.userData.pose = latestPointsEntry.renderable.userData.pose;
    if (settings.stixelsEnabled) {
      latestStixelEntry.renderable.geometry.resize(pointCount * 2);
    } else {
      latestStixelEntry.renderable.geometry.resize(0);
    }
    const stixelPositionAttribute = latestStixelEntry.renderable.geometry.attributes.position!;
    const stixelColorAttribute = latestStixelEntry.renderable.geometry.attributes.color!;
    // Iterate the point cloud data to update position and color attributes
    this.#updatePointCloudBuffers(
      pointCloud,
      tempFieldReaders,
      pointCount,
      settings,
      positionAttribute,
      colorAttribute,
      stixelPositionAttribute,
      stixelColorAttribute,
    );
  }

  public startFrame(currentTime: bigint, renderFrameId: string, fixedFrameId: string): void {
    this.#pointsHistory.updateHistoryFromCurrentTime(currentTime);
    this.#pointsHistory.updatePoses(currentTime, renderFrameId, fixedFrameId);
    if (this.userData.settings.stixelsEnabled) {
      this.#stixelsHistory.updateHistoryFromCurrentTime(currentTime);
      this.#stixelsHistory.updatePoses(currentTime, renderFrameId, fixedFrameId);
    }
  }

  public pushHistory(
    this: PointCloudHistoryRenderable,
    pointCloud: PointCloud | PointCloud2,
    originalMessage: RosObject | undefined,
    settings: LayerSettingsPointClouds,
    receiveTime: bigint,
  ): void {
    const messageTime = toNanoSec(getTimestamp(pointCloud));
    const pointsHistory = this.#pointsHistory;
    const stixelsHistory = this.#stixelsHistory;
    const material = this.userData.material;
    const stixelMaterial = this.userData.stixelMaterial;
    const topic = this.userData.topic;

    // Push a new (empty) entry to the history of points
    const geometry = createGeometry(topic, THREE.StaticDrawUsage);
    const points = new PointCloudRenderable(
      topic,
      {
        receiveTime: -1n, // unused
        messageTime: -1n, // unused
        frameId: "", //unused
        pose: getPose(pointCloud),
        settingsPath: [], //unused
        settings: { visible: true }, //unused
        topic,
        pointCloud,
        originalMessage,
      },
      geometry,
      material,
      this.userData.pickingMaterial,
      this.userData.instancePickingMaterial,
    );
    pointsHistory.addHistoryEntry({ receiveTime, messageTime, renderable: points });
    this.add(points);

    if (settings.stixelsEnabled) {
      const stixelGeometry = createStixelGeometry(topic, THREE.StaticDrawUsage);
      const stixels = new StixelsRenderable(
        topic,
        {
          receiveTime: -1n, // unused
          messageTime: -1n, // unused
          frameId: "", //unused
          pose: getPose(pointCloud),
          settingsPath: [], //unused
          settings: { visible: true }, //unused
          topic,
        },
        stixelGeometry,
        stixelMaterial,
      );
      stixelsHistory.addHistoryEntry({ receiveTime, messageTime, renderable: stixels });
      this.add(stixels);
    }
  }

  #invalidError(message: string): void {
    this.renderer.settings.errors.addToTopic(this.userData.topic, INVALID_POINTCLOUD, message);
    const lastEntry = this.#pointsHistory.latest();
    lastEntry.renderable.geometry.resize(0);
  }

  #validatePointCloud(pointCloud: PointCloud | PointCloud2): boolean {
    const maybeRos = pointCloud as Partial<PointCloud2>;
    return maybeRos.header
      ? this.#validateRosPointCloud(pointCloud as PointCloud2)
      : this.#validateFoxglovePointCloud(pointCloud as PointCloud);
  }

  #validateFoxglovePointCloud(pointCloud: PointCloud): boolean {
    const data = pointCloud.data;

    if (data.length % pointCloud.point_stride !== 0) {
      const message = `PointCloud data length ${data.length} is not a multiple of point_stride ${pointCloud.point_stride}`;
      this.#invalidError(message);
      return false;
    }

    if (pointCloud.fields.length === 0) {
      const message = `PointCloud has no fields`;
      this.#invalidError(message);
      return false;
    }

    return true;
  }

  #validateRosPointCloud(pointCloud: PointCloud2): boolean {
    const data = pointCloud.data;

    if (pointCloud.is_bigendian) {
      const message = `PointCloud2 is_bigendian=true is not supported`;
      this.#invalidError(message);
      return false;
    }

    if (data.length % pointCloud.point_step !== 0) {
      const message = `PointCloud2 data length ${data.length} is not a multiple of point_step ${pointCloud.point_step}`;
      this.#invalidError(message);
      return false;
    }

    if (pointCloud.fields.length === 0) {
      const message = `PointCloud2 has no fields`;
      this.#invalidError(message);
      return false;
    }

    if (data.length < pointCloud.height * pointCloud.row_step) {
      const message = `PointCloud2 data length ${data.length} is less than height ${pointCloud.height} * row_step ${pointCloud.row_step}`;
      this.renderer.settings.errors.addToTopic(this.userData.topic, INVALID_POINTCLOUD, message);
      // Allow this error for now since we currently ignore row_step
    }

    if (pointCloud.width * pointCloud.point_step > pointCloud.row_step) {
      const message = `PointCloud2 width ${pointCloud.width} * point_step ${pointCloud.point_step} is greater than row_step ${pointCloud.row_step}`;
      this.renderer.settings.errors.addToTopic(this.userData.topic, INVALID_POINTCLOUD, message);
      // Allow this error for now since we currently ignore row_step
    }

    return true;
  }

  #getPointCloudFieldReaders(
    output: PointCloudFieldReaders,
    pointCloud: PointCloud | PointCloud2,
    settings: LayerSettingsPointClouds,
  ): boolean {
    let xReader: FieldReader | undefined;
    let yReader: FieldReader | undefined;
    let zReader: FieldReader | undefined;
    let packedColorReader: FieldReader | undefined;
    let redReader: FieldReader | undefined;
    let greenReader: FieldReader | undefined;
    let blueReader: FieldReader | undefined;
    let alphaReader: FieldReader | undefined;

    const stride = getStride(pointCloud);

    // Determine the minimum bytes needed per point based on offset/size of each
    // field, so we can ensure point_step is >= this value
    let minBytesPerPoint = 0;

    for (const field of pointCloud.fields) {
      // Skip this field, we don't support counts other than 1
      if (!isSupportedField(field)) {
        continue;
      }
      const numericType = (field as Partial<PackedElementField>).type;
      const type = pointFieldType(field);

      if (field.offset < 0) {
        const message = `PointCloud field "${field.name}" has invalid offset ${field.offset}. Must be >= 0`;
        this.#invalidError(message);
        return false;
      }

      if (field.name === "x") {
        xReader = getReader(field, stride);
        if (!xReader) {
          const typeName = pointFieldTypeName(type);
          const message = `PointCloud field "x" is invalid. type=${typeName}, offset=${field.offset}, stride=${stride}`;
          this.#invalidError(message);
          return false;
        }
      } else if (field.name === "y") {
        yReader = getReader(field, stride);
        if (!yReader) {
          const typeName = pointFieldTypeName(type);
          const message = `PointCloud field "y" is invalid. type=${typeName}, offset=${field.offset}, stride=${stride}`;
          this.#invalidError(message);
          return false;
        }
      } else if (field.name === "z") {
        zReader = getReader(field, stride);
        if (!zReader) {
          const typeName = pointFieldTypeName(type);
          const message = `PointCloud field "z" is invalid. type=${typeName}, offset=${field.offset}, stride=${stride}`;
          this.#invalidError(message);
          return false;
        }
      } else if (field.name === "red") {
        redReader = getReader(field, stride, /*normalize*/ true);
      } else if (field.name === "green") {
        greenReader = getReader(field, stride, /*normalize*/ true);
      } else if (field.name === "blue") {
        blueReader = getReader(field, stride, /*normalize*/ true);
      } else if (field.name === "alpha") {
        alphaReader = getReader(field, stride, /*normalize*/ true);
      }

      const byteWidth = pointFieldWidth(type);
      minBytesPerPoint = Math.max(minBytesPerPoint, field.offset + byteWidth);

      if (field.name === settings.colorField) {
        // If the selected color mode is rgb/rgba and the field only has one channel with at least a
        // four byte width, force the color data to be interpreted as four individual bytes. This
        // overcomes a common problem where the color field data type is set to float32 or something
        // other than uint32
        const forceType =
          (settings.colorMode === "rgb" || settings.colorMode === "rgba") && byteWidth >= 4
            ? numericType != undefined
              ? NumericType.UINT32
              : PointFieldType.UINT32
            : undefined;
        packedColorReader = getReader(field, stride, /*normalize*/ false, forceType);
        if (!packedColorReader) {
          const typeName = pointFieldTypeName(type);
          const message = `PointCloud field "${field.name}" is invalid. type=${typeName}, offset=${field.offset}, stride=${stride}`;
          this.#invalidError(message);
          return false;
        }
      }
    }

    if (settings.colorFieldComputed === "distance") {
      packedColorReader = (view: DataView, pointOffset: number) => {
        return Math.hypot(
          xReader?.(view, pointOffset) ?? 0,
          yReader?.(view, pointOffset) ?? 0,
          zReader?.(view, pointOffset) ?? 0,
        );
      };
    }
    if (minBytesPerPoint > stride) {
      const message = `PointCloud stride ${stride} is less than minimum bytes per point ${minBytesPerPoint}`;
      this.#invalidError(message);
      return false;
    }

    const positionReaderCount = (xReader ? 1 : 0) + (yReader ? 1 : 0) + (zReader ? 1 : 0);
    if (positionReaderCount < 2) {
      const message = `PointCloud must contain at least two of x/y/z fields`;
      this.#invalidError(message);
      return false;
    }

    output.xReader = xReader ?? zeroReader;
    output.yReader = yReader ?? zeroReader;
    output.zReader = zReader ?? zeroReader;
    output.packedColorReader = packedColorReader ?? xReader ?? yReader ?? zReader ?? zeroReader;
    output.redReader = redReader ?? zeroReader;
    output.greenReader = greenReader ?? zeroReader;
    output.blueReader = blueReader ?? zeroReader;
    output.alphaReader = alphaReader ?? zeroReader;
    return true;
  }

  #minMaxColorValues(
    output: THREE.Vector2Tuple,
    colorReader: FieldReader,
    view: DataView,
    pointCount: number,
    pointStep: number,
    settings: LayerSettingsPointClouds,
  ): void {
    let minColorValue = settings.minValue ?? Number.POSITIVE_INFINITY;
    let maxColorValue = settings.maxValue ?? Number.NEGATIVE_INFINITY;
    if (
      NEEDS_MIN_MAX.includes(settings.colorMode) &&
      (settings.minValue == undefined || settings.maxValue == undefined)
    ) {
      for (let i = 0; i < pointCount; i++) {
        const pointOffset = i * pointStep;
        const colorValue = colorReader(view, pointOffset);
        minColorValue = Math.min(minColorValue, colorValue);
        maxColorValue = Math.max(maxColorValue, colorValue);
      }
      minColorValue = settings.minValue ?? minColorValue;
      maxColorValue = settings.maxValue ?? maxColorValue;
    }

    output[0] = minColorValue;
    output[1] = maxColorValue;
  }

  #updatePointCloudBuffers(
    pointCloud: PointCloud | PointCloud2,
    readers: PointCloudFieldReaders,
    pointCount: number,
    settings: LayerSettingsPointClouds,
    positionAttribute: THREE.BufferAttribute,
    colorAttribute: THREE.BufferAttribute,
    stixelPositionAttribute: THREE.BufferAttribute,
    stixelColorAttribute: THREE.BufferAttribute,
  ): void {
    const data = pointCloud.data;
    const pointStep = getStride(pointCloud);

    // When the message layout allows it (see getPointCloudFastPath), decode positions and
    // colors through typed-array views instead of per-point field readers
    const fastPath = getPointCloudFastPath(pointCloud, settings);
    if (fastPath) {
      this.#updatePointCloudBuffersFast(
        fastPath,
        data,
        pointStep,
        pointCount,
        settings,
        positionAttribute,
        colorAttribute,
        stixelPositionAttribute,
        stixelColorAttribute,
      );
    } else {
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const {
        xReader,
        yReader,
        zReader,
        packedColorReader,
        redReader,
        greenReader,
        blueReader,
        alphaReader,
      } = readers;

      // Update position attribute
      for (let i = 0; i < pointCount; i++) {
        const pointOffset = i * pointStep;
        const x = xReader(view, pointOffset);
        const y = yReader(view, pointOffset);
        const z = zReader(view, pointOffset);
        positionAttribute.setXYZ(i, x, y, z);
        if (settings.stixelsEnabled) {
          stixelPositionAttribute.setXYZ(i * 2, x, y, z);
          stixelPositionAttribute.setXYZ(i * 2 + 1, x, y, 0);
        }
      }

      // Update color attribute
      if (settings.colorMode === "rgba-fields") {
        for (let i = 0; i < pointCount; i++) {
          const pointOffset = i * pointStep;
          const r = redReader(view, pointOffset);
          const g = greenReader(view, pointOffset);
          const b = blueReader(view, pointOffset);
          const a = alphaReader(view, pointOffset);
          colorAttribute.setXYZW(i, r, g, b, a);
          if (settings.stixelsEnabled) {
            stixelColorAttribute.setXYZW(i * 2, r, g, b, a);
            stixelColorAttribute.setXYZW(i * 2 + 1, r, g, b, a);
          }
        }
      } else {
        // Iterate the point cloud data to determine min/max color values (if needed)
        this.#minMaxColorValues(
          tempMinMaxColor,
          packedColorReader,
          view,
          pointCount,
          pointStep,
          settings,
        );
        const [minColorValue, maxColorValue] = tempMinMaxColor;

        // Build a method to convert raw color field values to RGBA
        const colorConverter = getColorConverter(
          settings as typeof settings & { colorMode: typeof settings.colorMode },
          minColorValue,
          maxColorValue,
        );

        const isFlatColor = settings.colorMode === "flat";
        if (isFlatColor && pointCount > 0) {
          colorConverter(tempColor, 0);
        }
        for (let i = 0; i < pointCount; i++) {
          if (!isFlatColor) {
            const pointOffset = i * pointStep;
            const colorValue = packedColorReader(view, pointOffset);
            colorConverter(tempColor, colorValue);
          }
          colorAttribute.setXYZW(i, tempColor.r, tempColor.g, tempColor.b, tempColor.a);
          if (settings.stixelsEnabled) {
            stixelColorAttribute.setXYZW(i * 2, tempColor.r, tempColor.g, tempColor.b, tempColor.a);
            stixelColorAttribute.setXYZW(
              i * 2 + 1,
              tempColor.r,
              tempColor.g,
              tempColor.b,
              tempColor.a,
            );
          }
        }
      }
    }

    positionAttribute.needsUpdate = true;
    colorAttribute.needsUpdate = true;
    stixelPositionAttribute.needsUpdate = true;
    stixelColorAttribute.needsUpdate = true;
  }

  /**
   * Fused decode for tightly packed float32 x/y/z layouts, selected by getPointCloudFastPath.
   * Positions are copied through Float32Array views (a single memcpy when x/y/z span the whole
   * point) and colors are written straight into the normalized Uint8Array, skipping per-point
   * reader closures, DataView gets and BufferAttribute.setXYZ(W) overhead. The produced buffers
   * are byte-identical to the per-point reader loop above.
   */
  #updatePointCloudBuffersFast(
    fastPath: PointCloudFastPath,
    data: Uint8Array,
    pointStep: number,
    pointCount: number,
    settings: LayerSettingsPointClouds,
    positionAttribute: THREE.BufferAttribute,
    colorAttribute: THREE.BufferAttribute,
    stixelPositionAttribute: THREE.BufferAttribute,
    stixelColorAttribute: THREE.BufferAttribute,
  ): void {
    const positions = positionAttribute.array as Float32Array;
    const strideFloats = pointStep >>> 2;

    if (fastPath.xyzOffset === 0 && pointStep === 12) {
      // x/y/z span the entire point, so the message buffer can be uploaded with one memcpy
      positions.set(new Float32Array(data.buffer, data.byteOffset, pointCount * 3));
    } else {
      const floats = new Float32Array(data.buffer, data.byteOffset, data.byteLength >>> 2);
      const xyzFloat = fastPath.xyzOffset >>> 2;
      for (let i = 0, src = xyzFloat, dst = 0; i < pointCount; i++, src += strideFloats, dst += 3) {
        positions[dst] = floats[src]!;
        positions[dst + 1] = floats[src + 1]!;
        positions[dst + 2] = floats[src + 2]!;
      }
    }

    if (settings.stixelsEnabled) {
      const stixelPositions = stixelPositionAttribute.array as Float32Array;
      for (let i = 0, src = 0, dst = 0; i < pointCount; i++, src += 3, dst += 6) {
        stixelPositions[dst] = positions[src]!;
        stixelPositions[dst + 1] = positions[src + 1]!;
        stixelPositions[dst + 2] = positions[src + 2]!;
        stixelPositions[dst + 3] = positions[src]!;
        stixelPositions[dst + 4] = positions[src + 1]!;
        stixelPositions[dst + 5] = 0;
      }
    }

    // setXYZW() stores Math.round(value * 255) for a normalized Uint8Array attribute; writing
    // the rounded bytes through a Uint32Array view (little-endian platforms, i.e. all supported
    // ones) produces the exact same bytes with one store per point
    const colors = colorAttribute.array as Uint8Array;
    const colorWords = new Uint32Array(colors.buffer, colors.byteOffset, pointCount);
    if (fastPath.colorMode === "flat") {
      // The flat color converter ignores min/max; the arguments mirror #minMaxColorValues
      const colorConverter = getColorConverter(
        settings as LayerSettingsPointClouds & { colorMode: "flat" },
        settings.minValue ?? Number.POSITIVE_INFINITY,
        settings.maxValue ?? Number.NEGATIVE_INFINITY,
      );
      if (pointCount > 0) {
        colorConverter(tempColor, 0);
      }
      const colorWord =
        (Math.round(tempColor.r * 255) & 0xff) |
        ((Math.round(tempColor.g * 255) & 0xff) << 8) |
        ((Math.round(tempColor.b * 255) & 0xff) << 16) |
        ((Math.round(tempColor.a * 255) & 0xff) << 24);
      colorWords.fill(colorWord);
      if (settings.stixelsEnabled) {
        const stixelColors = stixelColorAttribute.array as Uint8Array;
        new Uint32Array(stixelColors.buffer, stixelColors.byteOffset, pointCount * 2).fill(
          colorWord,
        );
      }
      return;
    }

    const colorFloat = fastPath.colorOffset >>> 2;
    const stixelColors = stixelColorAttribute.array as Uint8Array;
    const stixelWords = settings.stixelsEnabled
      ? new Uint32Array(stixelColors.buffer, stixelColors.byteOffset, pointCount * 2)
      : undefined;

    if (fastPath.colorMode === "colormap" || fastPath.colorMode === "gradient") {
      const floats = new Float32Array(data.buffer, data.byteOffset, data.byteLength >>> 2);
      let minColorValue = settings.minValue ?? Number.POSITIVE_INFINITY;
      let maxColorValue = settings.maxValue ?? Number.NEGATIVE_INFINITY;
      if (settings.minValue == undefined || settings.maxValue == undefined) {
        for (let i = 0, src = colorFloat; i < pointCount; i++, src += strideFloats) {
          const val = floats[src]!;
          if (val < minColorValue || Number.isNaN(val)) {
            minColorValue = val;
          }
          if (val > maxColorValue || Number.isNaN(val)) {
            maxColorValue = val;
          }
        }
        minColorValue = settings.minValue ?? minColorValue;
        maxColorValue = settings.maxValue ?? maxColorValue;
      }
      const colorConverter = getColorConverter(
        settings as LayerSettingsPointClouds & { colorMode: "colormap" | "gradient" },
        minColorValue,
        maxColorValue,
      );
      for (let i = 0, src = colorFloat; i < pointCount; i++, src += strideFloats) {
        colorConverter(tempColor, floats[src]!);
        const colorWord =
          (Math.round(tempColor.r * 255) & 0xff) |
          ((Math.round(tempColor.g * 255) & 0xff) << 8) |
          ((Math.round(tempColor.b * 255) & 0xff) << 16) |
          ((Math.round(tempColor.a * 255) & 0xff) << 24);
        colorWords[i] = colorWord;
        if (stixelWords) {
          stixelWords[i * 2] = colorWord;
          stixelWords[i * 2 + 1] = colorWord;
        }
      }
      return;
    }

    const packedWords = new Uint32Array(data.buffer, data.byteOffset, data.byteLength >>> 2);
    // "rgb" mode replaces the message alpha with the explicit alpha setting
    const explicitAlphaBits = Math.round(settings.explicitAlpha * 255) << 24;
    for (let i = 0, src = colorFloat; i < pointCount; i++, src += strideFloats) {
      const packed = packedWords[src]!;
      // Same bytes as getColorBgra() + setXYZW(): packed is 0xAARRGGBB, attribute bytes are r,g,b,a
      const colorWord =
        ((packed >>> 16) & 0xff) |
        (packed & 0xff00) |
        ((packed & 0xff) << 16) |
        (fastPath.colorMode === "rgba" ? packed & 0xff000000 : explicitAlphaBits);
      colorWords[i] = colorWord;
      if (stixelWords) {
        stixelWords[i * 2] = colorWord;
        stixelWords[i * 2 + 1] = colorWord;
      }
    }
  }
}

export class PointClouds extends SceneExtension<PointCloudHistoryRenderable> {
  public static extensionId = "foxglove.PointClouds";
  #fieldsByTopic = new Map<string, string[]>();
  #fieldSignatureByTopic = new Map<string, string>();

  public constructor(renderer: IRenderer, name: string = PointClouds.extensionId) {
    super(name, renderer);
  }

  public override getSubscriptions(): readonly AnyRendererSubscription[] {
    return [
      {
        type: "schema",
        schemaNames: ROS_POINTCLOUD_DATATYPES,
        subscription: {
          handler: this.#handleRosPointCloud,
          filterQueue: this.#processMessageQueue.bind(this),
        },
      },
      {
        type: "schema",
        schemaNames: FOXGLOVE_POINTCLOUD_DATATYPES,
        subscription: {
          handler: this.#handleFoxglovePointCloud,
          filterQueue: this.#processMessageQueue.bind(this),
        },
      },
    ];
  }

  #processMessageQueue<T>(msgs: MessageEvent<T>[]): MessageEvent<T>[] {
    if (msgs.length === 0) {
      return msgs;
    }
    const msgsByTopic = _.groupBy(msgs, (msg) => msg.topic);
    const finalQueue: MessageEvent<T>[] = [];
    for (const topic in msgsByTopic) {
      const topicMsgs = msgsByTopic[topic]!;
      const userSettings = (this.renderer.config.topics[topic] ??
        {}) as Partial<LayerSettingsPointClouds>;
      // if the topic has a decaytime add all messages to queue for topic
      if ((userSettings.decayTime ?? DEFAULT_SETTINGS.decayTime) > 0) {
        finalQueue.push(...topicMsgs);
        continue;
      }
      const latestMsg = topicMsgs[topicMsgs.length - 1];
      if (latestMsg) {
        finalQueue.push(latestMsg);
      }
    }

    return finalQueue;
  }

  public override settingsNodes(): SettingsTreeEntry[] {
    const configTopics = this.renderer.config.topics;
    const handler = this.handleSettingsAction;
    const entries: SettingsTreeEntry[] = [];
    for (const topic of this.renderer.topics ?? []) {
      const isPointCloud = topicIsConvertibleToSchema(topic, ALL_POINTCLOUD_DATATYPES);
      if (!isPointCloud) {
        continue;
      }
      const config = (configTopics[topic.name] ?? {}) as Partial<LayerSettingsPointClouds>;
      const messageFields = this.#fieldsByTopic.get(topic.name) ?? POINT_CLOUD_REQUIRED_FIELDS;
      const node: SettingsTreeNodeWithActionHandler = pointSettingsNode(
        topic,
        messageFields,
        config,
      );
      node.fields!.stixelsEnabled = {
        label: "Stixel view",
        input: "boolean",
        value: config.stixelsEnabled ?? DEFAULT_SETTINGS.stixelsEnabled,
      };
      node.handler = handler;
      node.icon = "Points";
      entries.push({ path: ["topics", topic.name], node });
    }
    return entries;
  }

  public override startFrame(
    currentTime: bigint,
    renderFrameId: string,
    fixedFrameId: string,
  ): void {
    // Do not call super.startFrame() since we handle updatePose() manually.
    // Instead of updating the pose for each Renderable in this.renderables, we
    // update the pose of each THREE.Points object in the pointsHistory of each
    // renderable

    for (const [topic, renderable] of this.renderables) {
      if (!renderable.userData.settings.visible) {
        renderable.removeFromParent();
        renderable.dispose();
        this.renderables.delete(topic);
        continue;
      }
      renderable.startFrame(currentTime, renderFrameId, fixedFrameId);
    }
  }

  public override handleSettingsAction = (action: SettingsTreeAction): void => {
    const path = action.payload.path;
    if (action.action !== "update" || path.length !== 3) {
      return;
    }

    this.saveSetting(path, action.payload.value);

    // Update the renderable
    const topicName = path[1]!;
    const renderable = this.renderables.get(topicName);
    if (renderable) {
      const prevSettings = this.renderer.config.topics[topicName];
      const settings = { ...DEFAULT_SETTINGS, ...prevSettings };
      renderable.updatePointCloud(
        renderable.userData.latestPointCloud,
        renderable.userData.latestOriginalMessage,
        settings,
        renderable.userData.receiveTime,
      );
    }
  };

  #handleFoxglovePointCloud = (messageEvent: PartialMessageEvent<PointCloud>): void => {
    const { topic, schemaName } = messageEvent;
    const pointCloud = normalizePointCloud(messageEvent.message);
    const receiveTime = toNanoSec(messageEvent.receiveTime);
    const messageTime = toNanoSec(pointCloud.timestamp);
    const frameId = pointCloud.frame_id;

    this.#handlePointCloud(
      topic,
      schemaName,
      pointCloud,
      receiveTime,
      messageTime,
      messageEvent.message as RosObject,
      frameId,
    );
  };

  #handleRosPointCloud = (messageEvent: PartialMessageEvent<PointCloud2>): void => {
    const { topic, schemaName } = messageEvent;
    const pointCloud = normalizePointCloud2(messageEvent.message);
    const receiveTime = toNanoSec(messageEvent.receiveTime);
    const messageTime = toNanoSec(pointCloud.header.stamp);
    const frameId = pointCloud.header.frame_id;

    this.#handlePointCloud(
      topic,
      schemaName,
      pointCloud,
      receiveTime,
      messageTime,
      messageEvent.message as RosObject,
      frameId,
    );
  };

  #handlePointCloud(
    topic: string,
    schemaName: string,
    pointCloud: PointCloud | PointCloud2,
    receiveTime: bigint,
    messageTime: bigint,
    originalMessage: RosObject,
    frameId: string,
  ): void {
    // Update the mapping of topic to point cloud field names if any supported field layout changed
    let fields = this.#fieldsByTopic.get(topic);
    let signature = "";
    for (const field of pointCloud.fields) {
      if (isSupportedField(field)) {
        const datatype = "datatype" in field ? field.datatype : field.type;
        const count = "count" in field ? field.count : 1;
        signature += `${field.name}:${datatype}:${field.offset}:${count};`;
      }
    }
    let fieldsForTopicUpdated = false;
    if (fields == undefined || this.#fieldSignatureByTopic.get(topic) !== signature) {
      // Omit fields with count != 1 (only applies to ros pointclouds)
      // can't use filterMap here because of incompatible types
      fields = pointCloud.fields.filter(isSupportedField).map((field) => field.name);
      this.#fieldsByTopic.set(topic, fields);
      this.#fieldSignatureByTopic.set(topic, signature);
      fieldsForTopicUpdated = true;
      this.updateSettingsTree();
    }

    let renderable = this.renderables.get(topic);
    if (!renderable) {
      // Set the initial settings from default values merged with any user settings
      const userSettings = (this.renderer.config.topics[topic] ??
        {}) as Partial<LayerSettingsPointClouds>;
      const settings = { ...DEFAULT_SETTINGS, ...userSettings };

      // want to avoid setting this if fields didn't update
      if (settings.colorField == undefined && fieldsForTopicUpdated) {
        autoSelectColorSettings(settings, fields, {
          supportsPackedRgbModes: ROS_POINTCLOUD_DATATYPES.has(schemaName),
          supportsRgbaFieldsMode: FOXGLOVE_POINTCLOUD_DATATYPES.has(schemaName),
        });

        // Update user settings with the newly selected color field
        this.renderer.updateConfig((draft) => {
          const updatedUserSettings = { ...userSettings };
          updatedUserSettings.colorField = settings.colorField;
          updatedUserSettings.colorMode = settings.colorMode;
          updatedUserSettings.colorMap = settings.colorMap;
          draft.topics[topic] = updatedUserSettings;
        });
        this.updateSettingsTree();
      }

      const material = pointCloudMaterial(settings);
      const pickingMaterial = createPickingMaterial(settings);
      const instancePickingMaterial = createInstancePickingMaterial(settings);
      const stixelMaterial = createStixelMaterial(settings);

      renderable = new PointCloudHistoryRenderable(topic, this.renderer, {
        receiveTime,
        messageTime,
        frameId: this.renderer.normalizeFrameId(frameId),
        pose: makePose(),
        settingsPath: ["topics", topic],
        settings,
        topic,
        latestPointCloud: pointCloud,
        latestOriginalMessage: originalMessage,
        material,
        pickingMaterial,
        instancePickingMaterial,
        stixelMaterial,
      });

      this.add(renderable);
      this.renderables.set(topic, renderable);
    }

    const { settings } = renderable.userData;

    if (settings.decayTime > 0) {
      renderable.pushHistory(pointCloud, originalMessage, settings, receiveTime);
    }

    renderable.updatePointCloud(pointCloud, originalMessage, settings, receiveTime);
  }
}

function pointFieldType(field: PointField | PackedElementField): PointFieldType {
  const numericType = (field as Partial<PackedElementField>).type;
  return numericType != undefined
    ? numericTypeToPointFieldType(numericType)
    : (field as PointField).datatype;
}

function pointFieldTypeName(type: PointFieldType): string {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  return PointFieldType[type] ?? `${type}`;
}

function pointFieldWidth(type: PointFieldType): number {
  switch (type) {
    case PointFieldType.INT8:
    case PointFieldType.UINT8:
      return 1;
    case PointFieldType.INT16:
    case PointFieldType.UINT16:
      return 2;
    case PointFieldType.INT32:
    case PointFieldType.UINT32:
    case PointFieldType.FLOAT32:
      return 4;
    case PointFieldType.FLOAT64:
      return 8;
    default:
      return 0;
  }
}

function zeroReader(): number {
  return 0;
}

/**
 * Decides whether `#updatePointCloudBuffers` can use the fused fast path, which uploads
 * positions through Float32Array views and writes colors straight into the normalized
 * Uint8Array instead of calling per-point field readers and BufferAttribute.setXYZ(W).
 * All of the following must hold:
 * - little-endian data (guaranteed: ROS `is_bigendian` is rejected by #validateRosPointCloud
 *   and foxglove PointCloud is little-endian by definition)
 * - x/y/z are all present as float32 fields at contiguous offsets (y = x + 4, z = x + 8), so
 *   positions decode bit-identically (including NaN) without per-point DataView.getFloat32
 * - the point stride and data buffer are 4-byte aligned so Float32Array/Uint32Array views work
 * - color mode is "flat" (constant color, converted once), packed "rgb"/"rgba" whose color
 *   field resolves to the UINT32 reader at a 4-byte-aligned offset (including fields forced to
 *   UINT32 because their byte width is >= 4, mirroring #getPointCloudFieldReaders), or
 *   "colormap"/"gradient" whose color field is a 4-byte-aligned float32 within the point stride
 * - the color field is not the computed "distance" field
 * Everything else (non-float32 colormap/gradient, rgba-fields, non-float32 or scattered
 * x/y/z, unaligned packed colors) falls through to the per-point reader loop unchanged.
 */
function getPointCloudFastPath(
  pointCloud: PointCloud | PointCloud2,
  settings: LayerSettingsPointClouds,
): PointCloudFastPath | undefined {
  const colorMode = settings.colorMode;
  if (
    settings.colorFieldComputed === "distance" ||
    (colorMode !== "flat" &&
      colorMode !== "rgb" &&
      colorMode !== "rgba" &&
      colorMode !== "colormap" &&
      colorMode !== "gradient")
  ) {
    return undefined;
  }

  const stride = getStride(pointCloud);
  const data = pointCloud.data;
  if ((stride & 3) !== 0 || (data.byteOffset & 3) !== 0 || (data.byteLength & 3) !== 0) {
    return undefined;
  }

  let xField: PointField | PackedElementField | undefined;
  let yField: PointField | PackedElementField | undefined;
  let zField: PointField | PackedElementField | undefined;
  let colorField: PointField | PackedElementField | undefined;
  for (const field of pointCloud.fields) {
    if (!isSupportedField(field)) {
      continue;
    }
    if (field.name === "x") {
      xField = field;
    } else if (field.name === "y") {
      yField = field;
    } else if (field.name === "z") {
      zField = field;
    }
    if (field.name === settings.colorField) {
      colorField = field;
    }
  }
  if (!xField || !yField || !zField) {
    return undefined;
  }

  if (
    pointFieldType(xField) !== PointFieldType.FLOAT32 ||
    pointFieldType(yField) !== PointFieldType.FLOAT32 ||
    pointFieldType(zField) !== PointFieldType.FLOAT32
  ) {
    return undefined;
  }
  const xyzOffset = xField.offset;
  if (
    (xyzOffset & 3) !== 0 ||
    xyzOffset + 12 > stride ||
    yField.offset !== xyzOffset + 4 ||
    zField.offset !== xyzOffset + 8
  ) {
    return undefined;
  }

  if (colorMode === "flat") {
    return { colorMode, xyzOffset };
  }

  if (!colorField) {
    return undefined;
  }
  const colorType = pointFieldType(colorField);
  if (colorMode === "colormap" || colorMode === "gradient") {
    if (
      colorType !== PointFieldType.FLOAT32 ||
      (colorField.offset & 3) !== 0 ||
      colorField.offset + 4 > stride
    ) {
      return undefined;
    }
    return { colorMode, xyzOffset, colorOffset: colorField.offset };
  }
  // Mirror #getPointCloudFieldReaders: packed rgb/rgba fields with byte width >= 4 are forced to UINT32
  const effectiveColorType = pointFieldWidth(colorType) >= 4 ? PointFieldType.UINT32 : colorType;
  if (
    effectiveColorType !== PointFieldType.UINT32 ||
    (colorField.offset & 3) !== 0 ||
    colorField.offset + 4 > stride
  ) {
    return undefined;
  }
  return { colorMode, xyzOffset, colorOffset: colorField.offset };
}

function normalizePointField(field: PartialMessage<PointField> | undefined): PointField {
  if (!field) {
    return { name: "", offset: 0, datatype: PointFieldType.UNKNOWN, count: 0 };
  }
  return {
    name: field.name ?? "",
    offset: field.offset ?? 0,
    datatype: field.datatype ?? PointFieldType.UNKNOWN,
    count: field.count ?? 0,
  };
}

function normalizePackedElementField(
  field: PartialMessage<PackedElementField> | undefined,
): PackedElementField {
  return {
    name: field?.name ?? "",
    offset: field?.offset ?? 0,
    type: field?.type ?? 0,
  };
}

function normalizePointCloud(message: PartialMessage<PointCloud>): PointCloud {
  return {
    timestamp: normalizeTime(message.timestamp),
    frame_id: message.frame_id ?? "",
    pose: normalizePose(message.pose),
    point_stride: message.point_stride ?? 0,
    fields: message.fields?.map(normalizePackedElementField) ?? [],
    data: normalizeByteArray(message.data),
  };
}

function normalizePointCloud2(message: PartialMessage<PointCloud2>): PointCloud2 {
  return {
    header: normalizeHeader(message.header),
    height: message.height ?? 0,
    width: message.width ?? 0,
    fields: message.fields?.map(normalizePointField) ?? [],
    is_bigendian: message.is_bigendian ?? false,
    point_step: message.point_step ?? 0,
    row_step: message.row_step ?? 0,
    data: normalizeByteArray(message.data),
    is_dense: message.is_dense ?? false,
  };
}

function getTimestamp(pointCloud: PointCloud | PointCloud2): Time {
  const maybeRos = pointCloud as Partial<PointCloud2>;
  return maybeRos.header ? maybeRos.header.stamp : (pointCloud as PointCloud).timestamp;
}

function getFrameId(pointCloud: PointCloud | PointCloud2): string {
  const maybeRos = pointCloud as Partial<PointCloud2>;
  return maybeRos.header ? maybeRos.header.frame_id : (pointCloud as PointCloud).frame_id;
}

function getStride(pointCloud: PointCloud | PointCloud2): number {
  const maybeRos = pointCloud as Partial<PointCloud2>;
  return maybeRos.point_step ?? (pointCloud as PointCloud).point_stride;
}

function getPose(pointCloud: PointCloud | PointCloud2): Pose {
  const maybeFoxglove = pointCloud as Partial<PointCloud>;
  return maybeFoxglove.pose ?? makePose();
}

export function createStixelMaterial(settings: LayerSettingsPointClouds): THREE.LineBasicMaterial {
  const transparent = colorHasTransparency(settings);
  const material = new THREE.LineBasicMaterial({
    vertexColors: true,
    transparent,
    depthWrite: true,
  });
  return material;
}

function createStixelGeometry(topic: string, usage: THREE.Usage): DynamicBufferGeometry {
  const geometry = new DynamicBufferGeometry(usage);
  geometry.name = `${topic}:PointCloud:stixelGeometry`;
  geometry.createAttribute("position", Float32Array, 3);
  geometry.createAttribute("color", Uint8Array, 4, true);
  return geometry;
}

class StixelsRenderable extends Renderable<BaseUserData, /*TRenderer=*/ undefined> {
  #stixels: THREE.LineSegments<DynamicBufferGeometry, THREE.LineBasicMaterial>;
  public readonly geometry: DynamicBufferGeometry;

  public constructor(
    name: string,
    userData: BaseUserData,
    geometry: DynamicBufferGeometry,
    material: THREE.LineBasicMaterial,
  ) {
    super(name, undefined, userData);
    this.geometry = geometry;
    const stixels = new THREE.LineSegments<DynamicBufferGeometry, THREE.LineBasicMaterial>(
      geometry,
      material,
    );
    // We don't calculate the bounding sphere for points, so frustum culling is disabled
    stixels.frustumCulled = false;
    stixels.name = `${userData.topic}:PointCloud:stixels`;
    this.#stixels = stixels;
    this.add(stixels);
  }

  public override dispose(): void {
    this.#stixels.geometry.dispose();
  }

  public updateMaterial(material: THREE.LineBasicMaterial) {
    this.#stixels.material = material;
  }
}
