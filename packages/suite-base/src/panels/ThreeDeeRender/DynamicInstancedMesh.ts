// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import * as THREE from "three";

import { ColorRGBA, Vector3 } from "./ros";

const INITIAL_CAPACITY = 4;

function mergeUpdateRange(
  range: { offset: number; count: number },
  offset: number,
  count: number,
): void {
  if (range.count > 0) {
    const start = Math.min(range.offset, offset);
    const end = Math.max(range.offset + range.count, offset + count);
    range.offset = start;
    range.count = end - start;
  } else {
    range.offset = offset;
    range.count = count;
  }
}

/**
 * Extends InstancedMesh with a set() method that takes a list of points and
 * colors and dynamically resizes the buffer attributes.
 */
export class DynamicInstancedMesh<
  TGeometry extends THREE.BufferGeometry = THREE.BufferGeometry,
  TMaterial extends THREE.Material | THREE.Material[] = THREE.Material | THREE.Material[],
> extends THREE.InstancedMesh<TGeometry, TMaterial> {
  // Total size of the buffer attributes, which can be larger than .count (instances in use)
  #capacity: number;

  #prevCount = -1;

  public constructor(geometry: TGeometry, material: TMaterial, initialCapacity = INITIAL_CAPACITY) {
    super(geometry, material, 0);

    this.#capacity = initialCapacity;
    this.frustumCulled = false;
    this.#resize();
  }

  public set(
    points: Vector3[],
    scale: Vector3,
    colors: ColorRGBA[],
    defaultColor: ColorRGBA,
  ): void {
    const count = points.length;
    const prevCount = this.#prevCount;
    const resized = this.#setCount(count);
    this.#prevCount = count;

    const matArray = this.instanceMatrix.array as Float32Array;
    const colorArray = this.instanceColor!.array as Uint8ClampedArray;
    const sx = Math.fround(scale.x);
    const sy = Math.fround(scale.y);
    const sz = Math.fround(scale.z);
    const hasPerPointColors = colors.length > 0;
    const defR = (defaultColor.r * 255) | 0;
    const defG = (defaultColor.g * 255) | 0;
    const defB = (defaultColor.b * 255) | 0;

    let matDirtyMin = count;
    let matDirtyMax = -1;
    let colDirtyMin = count;
    let colDirtyMax = -1;

    for (let i = 0; i < count; i++) {
      const point = points[i]!;
      const px = Math.fround(point.x);
      const py = Math.fround(point.y);
      const pz = Math.fround(point.z);
      const mOff = i * 16;
      // Direct column-major write matching makeTranslation(px,py,pz).scale(sx,sy,sz)
      // without Matrix4 allocations/method calls, skipping unchanged slots.
      if (
        resized ||
        i >= prevCount ||
        matArray[mOff + 0] !== sx ||
        matArray[mOff + 5] !== sy ||
        matArray[mOff + 10] !== sz ||
        matArray[mOff + 12] !== px ||
        matArray[mOff + 13] !== py ||
        matArray[mOff + 14] !== pz ||
        matArray[mOff + 15] !== 1
      ) {
        matArray[mOff + 0] = sx;
        matArray[mOff + 1] = 0;
        matArray[mOff + 2] = 0;
        matArray[mOff + 3] = 0;
        matArray[mOff + 4] = 0;
        matArray[mOff + 5] = sy;
        matArray[mOff + 6] = 0;
        matArray[mOff + 7] = 0;
        matArray[mOff + 8] = 0;
        matArray[mOff + 9] = 0;
        matArray[mOff + 10] = sz;
        matArray[mOff + 11] = 0;
        matArray[mOff + 12] = px;
        matArray[mOff + 13] = py;
        matArray[mOff + 14] = pz;
        matArray[mOff + 15] = 1;
        if (i < matDirtyMin) {
          matDirtyMin = i;
        }
        matDirtyMax = i;
      }

      let cr = defR;
      let cg = defG;
      let cb = defB;
      if (hasPerPointColors) {
        const color = colors[i] ?? defaultColor;
        cr = (color.r * 255) | 0;
        cg = (color.g * 255) | 0;
        cb = (color.b * 255) | 0;
      }
      const cOff = i * 3;
      if (
        resized ||
        i >= prevCount ||
        colorArray[cOff + 0] !== cr ||
        colorArray[cOff + 1] !== cg ||
        colorArray[cOff + 2] !== cb
      ) {
        colorArray[cOff + 0] = cr;
        colorArray[cOff + 1] = cg;
        colorArray[cOff + 2] = cb;
        if (i < colDirtyMin) {
          colDirtyMin = i;
        }
        colDirtyMax = i;
      }
    }

    if (resized) {
      mergeUpdateRange(this.instanceMatrix.updateRange, 0, count * 16);
      this.instanceMatrix.needsUpdate = true;
      if (this.instanceColor) {
        mergeUpdateRange(this.instanceColor.updateRange, 0, count * 3);
        this.instanceColor.needsUpdate = true;
      }
    } else {
      if (matDirtyMax >= matDirtyMin) {
        mergeUpdateRange(
          this.instanceMatrix.updateRange,
          matDirtyMin * 16,
          (matDirtyMax - matDirtyMin + 1) * 16,
        );
        this.instanceMatrix.needsUpdate = true;
      }
      if (this.instanceColor && colDirtyMax >= colDirtyMin) {
        mergeUpdateRange(
          this.instanceColor.updateRange,
          colDirtyMin * 3,
          (colDirtyMax - colDirtyMin + 1) * 3,
        );
        this.instanceColor.needsUpdate = true;
      }
    }
  }

  #setCount(count: number): boolean {
    let resized = false;
    if (count > this.#capacity) {
      // Compute the target first. A large incoming marker batch must not allocate
      // and copy every intermediate capacity, and an exact fit needs no growth.
      do {
        this.#capacity += Math.trunc(this.#capacity / 2) + 16;
      } while (count > this.#capacity);
      this.#resize();
      resized = true;
    }
    this.count = count;
    return resized;
  }

  #resize() {
    const oldMatrixArray = this.instanceMatrix.array as Float32Array;
    const oldColorArray = this.instanceColor?.array as Uint8ClampedArray | undefined;

    const newMatrixArray = new Float32Array(this.#capacity * 16);
    const newColorArray = new Uint8ClampedArray(this.#capacity * 3);

    if (oldMatrixArray.length > 0) {
      newMatrixArray.set(oldMatrixArray);
    }
    if (oldColorArray && oldColorArray.length > 0) {
      newColorArray.set(oldColorArray);
    }

    // Dispose only the mesh's instance buffers, never its shared geometry/material.
    // This must happen before replacing the attributes observed by WebGLObjects.
    this.dispose();
    this.instanceMatrix = new THREE.InstancedBufferAttribute(newMatrixArray, 16);
    this.instanceColor = new THREE.InstancedBufferAttribute(newColorArray, 3, true);

    this.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.instanceColor.setUsage(THREE.DynamicDrawUsage);
    const resetMatrixRange = () => {
      this.instanceMatrix.updateRange.offset = 0;
      this.instanceMatrix.updateRange.count = -1;
    };
    const resetColorRange = () => {
      if (this.instanceColor) {
        this.instanceColor.updateRange.offset = 0;
        this.instanceColor.updateRange.count = -1;
      }
    };
    this.instanceMatrix.onUpload(resetMatrixRange);
    this.instanceColor.onUpload(resetColorRange);
  }
}
