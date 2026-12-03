/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

import * as THREE from "three";

import { DynamicInstancedMesh } from "./DynamicInstancedMesh";
import { DynamicLineGeometry } from "./DynamicLineGeometry";
import { OccupancyGrids } from "./renderables/OccupancyGrids";
import { PointClouds } from "./renderables/PointClouds";
import { RenderableTriangleList } from "./renderables/markers/RenderableTriangleList";
import { Marker, MarkerAction, MarkerType, PointFieldType } from "./ros";

function makeTriangleMarker(points: { x: number; y: number; z: number }[], color = { r: 1, g: 0.22, b: 0, a: 0.5 }): Marker {
  return {
    header: { frame_id: "world", stamp: { sec: 0, nsec: 0 } },
    ns: "feasible_regions",
    id: 1,
    type: MarkerType.TRIANGLE_LIST,
    action: MarkerAction.ADD,
    pose: { position: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
    scale: { x: 1, y: 1, z: 1 },
    color,
    lifetime: { sec: 0, nsec: 0 },
    frame_locked: false,
    points,
    colors: [],
    text: "",
    mesh_resource: "",
    mesh_use_embedded_materials: false,
  };
}

describe("3D hardening parity & zero-redundant-work guarantees", () => {
  it("RenderableTriangleList skips normals/bounds on identical repeated non-exact float64/uint8 hulls and on color-only edits", () => {
    const renderer = {
      normalizeFrameId: (id: string) => id,
      settings: { errors: { addToTopic: jest.fn(), removeFromTopic: jest.fn() } },
      config: { topics: {} },
    } as never;
    const pts = [
      { x: 0.1, y: 0.2, z: 0.3 },
      { x: 1.3, y: -0.7, z: 0.15 },
      { x: -0.4, y: 0.9, z: 1.1 },
    ];
    const renderable = new RenderableTriangleList(
      "/uav1/feasible_regions",
      makeTriangleMarker(pts),
      100n,
      renderer,
    );
    const mesh = renderable.children[0] as THREE.Mesh;
    const geom = mesh.geometry;
    const normalsSpy = jest.spyOn(geom, "computeVertexNormals");
    const sphereSpy = jest.spyOn(geom, "computeBoundingSphere");
    const posAttr = geom.attributes.position as THREE.BufferAttribute;
    const colAttr = geom.attributes.color as THREE.BufferAttribute;
    const posVer0 = posAttr.version;
    const colVer0 = colAttr.version;

    // Repeated identical hull with non-exact Float64 coords and unrepresentable normalized color:
    renderable.update(makeTriangleMarker(pts), 200n);
    expect(normalsSpy).not.toHaveBeenCalled();
    expect(sphereSpy).not.toHaveBeenCalled();
    expect(posAttr.version).toBe(posVer0);
    expect(colAttr.version).toBe(colVer0);

    // Color-only change uploads color buffer ONLY without recomputing normals or bounding sphere:
    renderable.update(makeTriangleMarker(pts, { r: 0.2, g: 0.8, b: 0.4, a: 0.5 }), 300n);
    expect(normalsSpy).not.toHaveBeenCalled();
    expect(sphereSpy).not.toHaveBeenCalled();
    expect(posAttr.version).toBe(posVer0);
    expect(colAttr.version).toBe(colVer0 + 1);

    // Position change recomputes normals and bounds cleanly:
    const moved = [{ x: 0.5, y: 0.2, z: 0.3 }, pts[1]!, pts[2]!];
    renderable.update(makeTriangleMarker(moved, { r: 0.2, g: 0.8, b: 0.4, a: 0.5 }), 400n);
    expect(normalsSpy).toHaveBeenCalledTimes(1);
    expect(sphereSpy).toHaveBeenCalledTimes(1);
    expect(posAttr.version).toBe(posVer0 + 1);

    renderable.dispose();
  });

  it("DynamicLineGeometry append expands boundingSphere accurately even when AABB is unchanged ((1,1,0) counterexample)", () => {
    const geom = new DynamicLineGeometry();
    const base = [
      { x: -1, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
      { x: 0, y: -1, z: 0 },
      { x: 0, y: 1, z: 0 },
    ];
    geom.setPoints(base, "strip");
    expect(geom.boundingSphere!.radius).toBeCloseTo(1, 5);

    const extended = [...base, { x: 1, y: 1, z: 0 }];
    geom.appendPoints(extended, base.length);
    const ref = new DynamicLineGeometry();
    ref.setPoints(extended, "strip");

    expect(geom.boundingBox).toEqual(ref.boundingBox);
    expect(geom.boundingSphere!.center).toEqual(ref.boundingSphere!.center);
    expect(geom.boundingSphere!.radius).toBeCloseTo(Math.SQRT2, 5);
    expect(geom.boundingSphere!.radius).toBeCloseTo(ref.boundingSphere!.radius, 5);
    geom.dispose();
    ref.dispose();
  });

  it("DynamicInstancedMesh matches Matrix4 translation+scale bit-identically and skips unchanged uploads", () => {
    const mesh = new DynamicInstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
    const pts = [
      { x: 1.5, y: -2.25, z: 0.5 },
      { x: 3.1, y: 4.2, z: -1.3 },
    ];
    const scale = { x: 0.2, y: 0.3, z: 0.4 };
    const color = { r: 0.5, g: 0.25, b: 1, a: 1 };
    mesh.set(pts, scale, [], color);

    const expected = new THREE.Matrix4()
      .makeTranslation(pts[1]!.x, pts[1]!.y, pts[1]!.z)
      .scale(new THREE.Vector3(scale.x, scale.y, scale.z));
    const expectedF32 = new Float32Array(expected.elements);
    const actual = new THREE.Matrix4();
    mesh.getMatrixAt(1, actual);
    expect([...actual.elements]).toEqual([...expectedF32]);

    const matVer = mesh.instanceMatrix.version;
    const colVer = mesh.instanceColor!.version;
    mesh.set(pts, scale, [], color);
    expect(mesh.instanceMatrix.version).toBe(matVer);
    expect(mesh.instanceColor!.version).toBe(colVer);

    // Simulate WebGL completing the initial buffer upload (resets updateRange to -1):
    mesh.instanceMatrix.onUploadCallback();
    mesh.instanceColor!.onUploadCallback();

    // Updating only index 1 sets narrow updateRange on index 1 only:
    const pts2 = [pts[0]!, { x: 9.0, y: 4.2, z: -1.3 }];
    mesh.set(pts2, scale, [], color);
    expect(mesh.instanceMatrix.version).toBe(matVer + 1);
    expect(mesh.instanceMatrix.updateRange).toEqual({ offset: 16, count: 16 });
    expect(mesh.instanceColor!.version).toBe(colVer);

    // P1-6: A second consecutive update BEFORE GPU upload mutating index 0 MUST union
    // pending ranges [0, 32) instead of overwriting [16, 32):
    const pts3 = [{ x: -5.0, y: -2.25, z: 0.5 }, pts2[1]!];
    mesh.set(pts3, scale, [], color);
    expect(mesh.instanceMatrix.updateRange).toEqual({ offset: 0, count: 32 });
    // After upload resets the range, a single-instance edit is narrow again:
    mesh.instanceMatrix.onUploadCallback();
    const pts4 = [pts3[0]!, { x: 11.0, y: 4.2, z: -1.3 }];
    mesh.set(pts4, scale, [], color);
    expect(mesh.instanceMatrix.updateRange).toEqual({ offset: 16, count: 16 });

    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
    mesh.dispose();
  });

  it("OccupancyGrids rebinds pickingMaterial texture on resize and fills all 256 signed int8 LUT entries accurately", () => {
    const renderer = {
      normalizeFrameId: (id: string) => id,
      settings: {
        errors: { addToTopic: jest.fn(), removeFromTopic: jest.fn() },
        setNodesForKey: jest.fn(),
      },
      sharedGeometry: {
        getGeometry: (_id: string, create: () => THREE.BufferGeometry) => create(),
      },
      config: { topics: { "/map": { visible: true, colorMode: "costmap", alpha: 0.75 } } },
      updateConfig: jest.fn(),
      updateSettingsTree: jest.fn(),
      queueAnimationFrame: jest.fn(),
    } as never;
    const ext = new OccupancyGrids(renderer);
    const handler = ext.getSubscriptions()[0]!.subscription.handler as (ev: unknown) => void;

    // 16x16 grid covering all 256 signed int8 values (-128..127):
    const all256 = new Int8Array(256);
    for (let i = 0; i < 256; i++) {
      all256[i] = (i << 24) >> 24;
    }
    handler({
      topic: "/map",
      receiveTime: { sec: 1, nsec: 0 },
      message: {
        header: { frame_id: "map", stamp: { sec: 1, nsec: 0 } },
        info: {
          resolution: 0.1,
          width: 16,
          height: 16,
          origin: { position: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
        },
        data: all256,
      },
    });

    const renderable = ext.renderables.get("/map")!;
    expect(renderable).toBeDefined();
    const tex1 = renderable.userData.texture;
    expect(renderable.userData.pickingMaterial.uniforms.map!.value).toBe(tex1);
    const rgba = tex1.image.data;
    // Costmap cell 0 -> transparent (0,0,0,0)
    expect([...rgba.slice(0, 4)]).toEqual([0, 0, 0, 0]);
    // Costmap cell 99 -> cyan (0, 255, 255, round(255 * 0.75)=191)
    expect([...rgba.slice(99 * 4, 99 * 4 + 4)]).toEqual([0, 255, 255, 191]);
    // Costmap cell 100 -> purple (255, 0, 255, 191)
    expect([...rgba.slice(100 * 4, 100 * 4 + 4)]).toEqual([255, 0, 255, 191]);
    // Costmap cell -1 (index 255) -> (112, 137, 134, 191)
    expect([...rgba.slice(255 * 4, 255 * 4 + 4)]).toEqual([112, 137, 134, 191]);

    // Resize to 32x16 -> new DataTexture MUST be rebound on BOTH display material and pickingMaterial!
    handler({
      topic: "/map",
      receiveTime: { sec: 2, nsec: 0 },
      message: {
        header: { frame_id: "map", stamp: { sec: 2, nsec: 0 } },
        info: {
          resolution: 0.1,
          width: 32,
          height: 16,
          origin: { position: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
        },
        data: new Int8Array(32 * 16),
      },
    });
    const tex2 = renderable.userData.texture;
    expect(tex2).not.toBe(tex1);
    expect(renderable.userData.material.map).toBe(tex2);
    expect(renderable.userData.pickingMaterial.uniforms.map!.value).toBe(tex2);
    ext.dispose();
  });

  it("PointClouds colormap/gradient fast path matches scalar fallback bit-identically and invalidates same-count field switches", () => {
    const makeRenderer = (colorMode: "colormap" | "gradient", colorField: string) =>
      ({
        normalizeFrameId: (id: string) => id,
        settings: {
          errors: { addToTopic: jest.fn(), removeFromTopic: jest.fn() },
          setNodesForKey: jest.fn(),
        },
        config: {
          topics: {
            "/cloud": {
              visible: true,
              colorMode,
              colorField,
              colorMap: "turbo",
              gradient: ["#ff0000ff", "#0000ffff"],
            },
          },
        },
        topics: [{ name: "/cloud", schemaName: "sensor_msgs/PointCloud2" }],
        updateConfig: jest.fn(),
        updateSettingsTree: jest.fn(),
        queueAnimationFrame: jest.fn(),
      }) as never;

    const buildCloud = (
      values: [number, number, number, number][],
      fourthName: string,
      padByteOffset: number,
    ) => {
      const stride = 16;
      const raw = new ArrayBuffer(padByteOffset + values.length * stride);
      const view = new DataView(raw, padByteOffset, values.length * stride);
      values.forEach(([x, y, z, w], i) => {
        const off = i * stride;
        view.setFloat32(off + 0, x, true);
        view.setFloat32(off + 4, y, true);
        view.setFloat32(off + 8, z, true);
        view.setFloat32(off + 12, w, true);
      });
      return {
        header: { frame_id: "world", stamp: { sec: 1, nsec: 0 } },
        height: 1,
        width: values.length,
        fields: [
          { name: "x", offset: 0, datatype: PointFieldType.FLOAT32, count: 1 },
          { name: "y", offset: 4, datatype: PointFieldType.FLOAT32, count: 1 },
          { name: "z", offset: 8, datatype: PointFieldType.FLOAT32, count: 1 },
          { name: fourthName, offset: 12, datatype: PointFieldType.FLOAT32, count: 1 },
        ],
        is_bigendian: false,
        point_step: stride,
        row_step: values.length * stride,
        data: new Uint8Array(raw, padByteOffset, values.length * stride),
        is_dense: true,
      };
    };

    const pts: [number, number, number, number][] = [
      [0, 1, 2, 0.0],
      [3, -4, 5, 12.5],
      [-1, 0.5, 9, 50.0],
      [2, 2, -2, 100.0],
    ];

    for (const mode of ["colormap", "gradient"] as const) {
      const fastExt = new PointClouds(makeRenderer(mode, "intensity"));
      const slowExt = new PointClouds(makeRenderer(mode, "intensity"));
      const fastHandler = fastExt.getSubscriptions()[0]!.subscription.handler as (ev: unknown) => void;
      const slowHandler = slowExt.getSubscriptions()[0]!.subscription.handler as (ev: unknown) => void;

      // Aligned byteOffset=0 hits Float32Array/Uint32Array fast path; byteOffset=2 forces scalar DataView fallback:
      fastHandler({
        topic: "/cloud",
        receiveTime: { sec: 1, nsec: 0 },
        message: buildCloud(pts, "intensity", 0),
      });
      slowHandler({
        topic: "/cloud",
        receiveTime: { sec: 1, nsec: 0 },
        message: buildCloud(pts, "intensity", 2),
      });

      const fastPoints = fastExt.renderables.get("/cloud")!.children[0] as THREE.Points;
      const slowPoints = slowExt.renderables.get("/cloud")!.children[0] as THREE.Points;
      expect([...(fastPoints.geometry.attributes.position!.array as Float32Array)]).toEqual([
        ...(slowPoints.geometry.attributes.position!.array as Float32Array),
      ]);
      expect([...(fastPoints.geometry.attributes.color!.array as Uint8Array)]).toEqual([
        ...(slowPoints.geometry.attributes.color!.array as Uint8Array),
      ]);

      // Same-count field switch ([x,y,z,intensity] -> [x,y,z,ring]) MUST refresh fieldsByTopic:
      fastHandler({
        topic: "/cloud",
        receiveTime: { sec: 2, nsec: 0 },
        message: buildCloud(pts, "ring", 0),
      });
      const nodes = fastExt.settingsNodes();
      const colorFieldOptions =
        (nodes[0]?.node.fields?.colorField as { options?: { value: string }[] } | undefined)
          ?.options ?? [];
      expect(colorFieldOptions.some((o) => o.value === "ring")).toBe(true);
      expect(colorFieldOptions.some((o) => o.value === "intensity")).toBe(false);

      fastExt.dispose();
      slowExt.dispose();
    }
  });
});
