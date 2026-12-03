// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as THREE from "three";

import { RenderableMarker } from "./RenderableMarker";
import { markerHasTransparency, makeStandardVertexColorMaterial } from "./materials";
import { DynamicBufferGeometry } from "../../DynamicBufferGeometry";
import type { Renderer } from "../../Renderer";
import { rgbaToLinear } from "../../color";
import { Marker, Vector3 } from "../../ros";

const NOT_DIVISIBLE_ERR = "NOT_DIVISIBLE";
const EMPTY_ERR = "EMPTY";
const COLORS_MISMATCH_ERR = "COLORS_MISMATCH";
const INVALID_POINT_ERR = "INVALID_POINT";

const tempColor = { r: 0, g: 0, b: 0, a: 0 };

function toNormalizedByte(value: number): number {
  return Math.round(THREE.MathUtils.clamp(value, 0, 1) * 255);
}

export class RenderableTriangleList extends RenderableMarker {
  #mesh: THREE.Mesh<DynamicBufferGeometry, THREE.MeshStandardMaterial>;
  #prevVertexCount = -1;

  public constructor(
    topic: string,
    marker: Marker,
    receiveTime: bigint | undefined,
    renderer: Renderer,
  ) {
    super(topic, marker, receiveTime, renderer);

    this.#mesh = new THREE.Mesh(
      new DynamicBufferGeometry(),
      makeStandardVertexColorMaterial(marker),
    );
    this.#mesh.castShadow = true;
    this.#mesh.receiveShadow = true;
    this.add(this.#mesh);

    this.update(marker, receiveTime);
  }

  public override dispose(): void {
    this.#mesh.material.dispose();
    this.#mesh.geometry.dispose();
  }

  public override update(newMarker: Marker, receiveTime: bigint | undefined): void {
    const prevMarker = this.userData.marker;
    super.update(newMarker, receiveTime);
    const marker = this.userData.marker;

    let vertexCount = marker.points.length;
    if (vertexCount === 0) {
      this.renderer.settings.errors.addToTopic(
        this.userData.topic,
        EMPTY_ERR,
        `TRIANGLE_LIST: points is empty`,
      );
      this.#mesh.geometry.resize(0);
      this.#prevVertexCount = 0;
      return;
    }
    if (vertexCount % 3 !== 0) {
      const markerId = `${marker.ns.length > 0 ? marker.ns + ":" : ""}${marker.id}`;
      this.renderer.settings.errors.addToTopic(
        this.userData.topic,
        NOT_DIVISIBLE_ERR,
        `TRIANGLE_LIST: points.length ${vertexCount} is not divisible by 3 for marker ${markerId}`,
      );
      vertexCount = Math.floor(vertexCount / 3) * 3;
    }
    if (marker.colors.length !== 0 && marker.colors.length !== vertexCount) {
      const markerId = `${marker.ns.length > 0 ? marker.ns + ":" : ""}${marker.id}`;
      this.renderer.settings.errors.addToTopic(
        this.userData.topic,
        COLORS_MISMATCH_ERR,
        `TRIANGLE_LIST: colors.length ${marker.colors.length} != points.length ${vertexCount} for marker ${markerId}`,
      );
      // Non-critical, we'll fall back to the default color if needed
    }

    const transparent = markerHasTransparency(marker);
    if (transparent !== markerHasTransparency(prevMarker)) {
      this.#mesh.material.transparent = transparent;
      this.#mesh.material.depthWrite = !transparent;
      this.#mesh.material.needsUpdate = true;
    }

    const geometry = this.#mesh.geometry;
    const sizeChanged = vertexCount !== this.#prevVertexCount;
    geometry.resize(vertexCount);
    if (!geometry.attributes.position) {
      geometry.createAttribute("position", Float32Array, 3);
    }
    if (!geometry.attributes.normal) {
      geometry.createAttribute("normal", Float32Array, 3);
    }
    if (!geometry.attributes.color) {
      geometry.createAttribute("color", Uint8Array, 4, true);
    }

    const vertices = geometry.attributes.position!;
    const colors = geometry.attributes.color!;
    const posArr = vertices.array as Float32Array;
    const colArr = colors.array as Uint8Array;

    const hasVertexColors = marker.colors.length > 0;
    let uniformR = 0;
    let uniformG = 0;
    let uniformB = 0;
    let uniformA = 0;
    if (!hasVertexColors) {
      rgbaToLinear(tempColor, marker.color);
      uniformR = toNormalizedByte(tempColor.r);
      uniformG = toNormalizedByte(tempColor.g);
      uniformB = toNormalizedByte(tempColor.b);
      uniformA = toNormalizedByte(tempColor.a);
    }

    // Compare against the quantized Float32/Uint8 representations actually stored
    // in the GPU buffers so identical repeated messages never falsely dirty geometry.
    let positionsChanged = sizeChanged;
    let colorsChanged = sizeChanged;
    for (let i = 0; i < vertexCount; i++) {
      const point = marker.points[i]!;
      if (!isPointValid(point)) {
        this.renderer.settings.errors.addToTopic(
          this.userData.topic,
          INVALID_POINT_ERR,
          `TRIANGLE_LIST: point at index ${i} is not finite`,
        );
        continue;
      }
      const pIdx = i * 3;
      const px = Math.fround(point.x);
      const py = Math.fround(point.y);
      const pz = Math.fround(point.z);
      if (posArr[pIdx] !== px || posArr[pIdx + 1] !== py || posArr[pIdx + 2] !== pz) {
        posArr[pIdx] = px;
        posArr[pIdx + 1] = py;
        posArr[pIdx + 2] = pz;
        positionsChanged = true;
      }

      let cr = uniformR;
      let cg = uniformG;
      let cb = uniformB;
      let ca = uniformA;
      if (hasVertexColors) {
        rgbaToLinear(tempColor, marker.colors[i] ?? marker.color);
        cr = toNormalizedByte(tempColor.r);
        cg = toNormalizedByte(tempColor.g);
        cb = toNormalizedByte(tempColor.b);
        ca = toNormalizedByte(tempColor.a);
      }
      const cIdx = i * 4;
      if (
        colArr[cIdx] !== cr ||
        colArr[cIdx + 1] !== cg ||
        colArr[cIdx + 2] !== cb ||
        colArr[cIdx + 3] !== ca
      ) {
        colArr[cIdx] = cr;
        colArr[cIdx + 1] = cg;
        colArr[cIdx + 2] = cb;
        colArr[cIdx + 3] = ca;
        colorsChanged = true;
      }
    }

    this.#prevVertexCount = vertexCount;
    if (positionsChanged) {
      vertices.needsUpdate = true;
      // Rebuild normals and bounds only when vertex positions or vertex count changed.
      geometry.computeVertexNormals();
      geometry.computeBoundingSphere();
    }
    if (colorsChanged) {
      colors.needsUpdate = true;
    }
  }
}

function isPointValid(pt: Vector3): boolean {
  return Number.isFinite(pt.x) && Number.isFinite(pt.y) && Number.isFinite(pt.z);
}
