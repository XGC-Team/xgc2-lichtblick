// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

// SPDX-License-Identifier: MPL-2.0
"use strict";
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const path = require("node:path");
const test = require("node:test");

const {
  VIEWER_DEFAULTS,
  mapRobotFact,
  mapViewInput,
  prepareLayout,
  robotViewpoint,
} = require("../launcher/prepare-layout.cjs");
const fixtures = require("../launcher/testdata/frozen-layouts.json");

test("current frozen robot source selects a mixed fleet without legacy binding fields", () => {
  const input = structuredClone(fixtures.find((f) => f.name === "hybrid-mixed").input);
  for (const robot of input.robots) {
    assert.equal(Object.hasOwn(robot.binding, "hybridSource"), false);
  }
  assert.doesNotThrow(() => prepareLayout(mapViewInput(input)));
});

test("obstacle geometry visibility is independent of scene binding and cloud topics", () => {
  const input = structuredClone(fixtures.find((f) => f.input.parameters.sceneNamespace)?.input);
  assert.ok(input);
  input.parameters.obstacleSceneVisible = false;
  const { layout } = prepareLayout(mapViewInput(input));
  assert.equal(layout.configById["3D!xgc2"].scene.obstacleScene, undefined);
  input.parameters.obstacleSceneVisible = true;
  assert.ok(prepareLayout(mapViewInput(input)).layout.configById["3D!xgc2"].scene.obstacleScene);
});

test("optional obstacleSceneColor overrides 3D and AR obstacle color and rejects invalid RGBA tuples", () => {
  const sceneFixture = fixtures.find((f) => f.input.parameters.sceneNamespace);
  assert.ok(sceneFixture);

  // Omitted / null leaves the default scene style untouched.
  const omitted = structuredClone(sceneFixture.input);
  assert.deepEqual(prepareLayout(mapViewInput(omitted)).layout.configById["3D!xgc2"].scene.obstacleScene, {
    namespace: omitted.parameters.sceneNamespace,
  });
  omitted.parameters.obstacleSceneColor = null;
  assert.deepEqual(prepareLayout(mapViewInput(omitted)).layout.configById["3D!xgc2"].scene.obstacleScene, {
    namespace: omitted.parameters.sceneNamespace,
  });

  // Valid RGBA tuple overrides 3D color directly and scales AR glass alpha by 0.4.
  const paperBlue = [0.0273, 0.2159, 0.6376, 1.0];
  const colored = structuredClone(sceneFixture.input);
  colored.parameters.obstacleSceneColor = [...paperBlue];
  const colored3d = prepareLayout(mapViewInput(colored)).layout.configById["3D!xgc2"].scene.obstacleScene;
  assert.deepEqual(colored3d, {
    namespace: colored.parameters.sceneNamespace,
    color: paperBlue,
  });

  const arFixture = fixtures.find((f) => f.input.layoutMode !== "3d");
  assert.ok(arFixture);
  const arColored = structuredClone(arFixture.input);
  arColored.parameters.sceneNamespace = "/xgc_scene";
  arColored.parameters.obstacleSceneVisible = true;
  arColored.parameters.obstacleSceneColor = [...paperBlue];
  const arLayout = prepareLayout(mapViewInput(arColored)).layout;
  assert.deepEqual(arLayout.configById["3D!xgc2"].scene.obstacleScene, {
    namespace: "/xgc_scene",
    color: paperBlue,
  });
  assert.deepEqual(arLayout.configById["Image!xgc2-camera-ar"].scene.obstacleScene, {
    namespace: "/xgc_scene",
    opacity: 0.4,
    color: [0.0273, 0.2159, 0.6376, 0.4],
  });

  // Invalid values are rejected cleanly.
  for (const invalid of ["#0737a3", [0, 0.5, 1], [0, 0.5, 1, 1.5], [0, 0.5, -0.1, 1], [0, 0.5, Number.NaN, 1], [0, 0.5, 1, "1"]]) {
    const bad = structuredClone(sceneFixture.input);
    bad.parameters.obstacleSceneColor = invalid;
    assert.throws(() => prepareLayout(mapViewInput(bad)), /invalid obstacleSceneColor/);
  }
});

for (const f of fixtures) {
  test(`preserves the layout bytes of ${f.name}`, () => {
    const before = structuredClone(f.input);
    const value = prepareLayout(mapViewInput(f.input));
    assert.deepEqual(value.layout, f.layout);
    // Frozen expected bytes include the current description transport.
    assert.equal(
      createHash("sha256").update(JSON.stringify(value.layout)).digest("hex"),
      f.layoutSha256,
    );
    assert.deepEqual(f.input, before, "frozen facts are unchanged");
    assert.equal(Object.hasOwn(value, "allowedTopics"), false);
    assert.equal(Object.hasOwn(value, "displayRelays"), false);
  });
}

test("simple lidar visibility changes only the builtin cloud layer and preserves the blue map", () => {
  const input = structuredClone(fixtures.find((f) => f.name === "lidar-fleet").input);
  input.visualizationTopics.push({
    topic: "/xgc/scene/reference_cloud",
    messageType: "sensor_msgs/PointCloud2",
    role: "semantic",
    expectedFrame: "world",
    visible3d: true,
    visibleAr: false,
    color: "#2196f3e6",
  });
  const defaultTopics = prepareLayout(mapViewInput(input)).layout.configById["3D!xgc2"].topics;
  const lidarTopics = Object.keys(defaultTopics).filter((name) =>
    name.endsWith("/simple_lidar/points"),
  );
  assert.ok(lidarTopics.length > 0);
  for (const topic of lidarTopics) {
    assert.equal(defaultTopics[topic].visible, false);
  }

  input.parameters.simpleLidarVisible = false;
  const before = structuredClone(input);
  const hidden = prepareLayout(mapViewInput(input));
  const hiddenTopics = hidden.layout.configById["3D!xgc2"].topics;
  for (const topic of lidarTopics) {
    assert.deepEqual(hiddenTopics[topic], { ...defaultTopics[topic], visible: false });
  }
  assert.equal(hiddenTopics["/xgc/scene/reference_cloud"].colorMode, "flat");
  assert.equal(hiddenTopics["/xgc/scene/reference_cloud"].flatColor, "#2196f3e6");
  assert.deepEqual(input, before, "visibility does not rewrite frozen sensor configuration");
  input.parameters.simpleLidarVisible = true;
  const visibleTopics = prepareLayout(mapViewInput(input)).layout.configById["3D!xgc2"].topics;
  for (const topic of lidarTopics) {
    assert.deepEqual(visibleTopics[topic], { ...defaultTopics[topic], visible: true });
  }
  assert.deepEqual(
    visibleTopics["/xgc/scene/reference_cloud"],
    defaultTopics["/xgc/scene/reference_cloud"],
  );
});

test("simple lidar visibility is an authored boolean", () => {
  const input = structuredClone(fixtures[0].input);
  input.parameters.simpleLidarVisible = "false";
  assert.throws(() => prepareLayout(mapViewInput(input)), /simpleLidarVisible/);
});

test("reference grids stay in world coordinates when a robot is followed", () => {
  let grids = 0;
  for (const fixture of fixtures) {
    const { layout } = prepareLayout(mapViewInput(fixture.input));
    for (const config of Object.values(layout.configById)) {
      const grid = config.layers?.["xgc2-grid"];
      if (!grid) {
        continue;
      }
      grids++;
      assert.equal(grid.frameId, "world", fixture.name);
    }
  }
  assert.ok(grids > 0);
});

test("robot models consume latched descriptions for every robot kind and view", () => {
  const kinds = new Set();
  for (const fixture of fixtures) {
    const { layout } = prepareLayout(mapViewInput(fixture.input));
    for (const config of Object.values(layout.configById)) {
      for (const layer of Object.values(config.layers ?? {})) {
        if (layer.layerId !== "foxglove.Urdf") {
          continue;
        }
        const robot = fixture.input.robots.find((r) => r.namespace === `/${layer.label}`);
        kinds.add(robot.kind);
        assert.equal(layer.sourceType, "topic");
        assert.equal(layer.topic, `${robot.namespace}/visual_robot_description`);
        assert.equal(Object.hasOwn(layer, "parameter"), false);
      }
    }
  }
  assert.ok(kinds.has("px4_multirotor") && kinds.has("scout_mini") && kinds.has("mecanum_ugv"));
});

test("camera AR renders the simulated roster independently of camera topic names", () => {
  const input = structuredClone(fixtures.find((f) => f.name === "replay-pixels").input);
  input.camera = {
    imageTopic: "/xgc/camera/world/video_h264",
    infoTopic: "/xgc/camera/world/camera_info",
  };
  input.parameters.mecanumModelScale = 1.5;
  for (const runMode of ["simulation", "hybrid", "physical"]) {
    input.runMode = runMode;
    for (const robot of input.robots) {
      robot.source =
        runMode === "hybrid" ? (robot.slotId === "uav2" ? "physical" : "simulation") : runMode;
    }
    const ar = prepareLayout(mapViewInput(input)).layout.configById["Image!xgc2-camera-ar"];
    const expected = input.robots.filter((r) => r.source === "simulation");
    const layers = Object.values(ar.layers ?? {});
    assert.equal(layers.length, expected.length, runMode);
    for (const robot of expected) {
      const layer = layers.find(
        (value) => value.topic === `${robot.namespace}/visual_robot_description`,
      );
      assert.ok(layer, robot.namespace);
      if (robot.kind === "mecanum_ugv") {
        assert.equal(layer.scale, 1.5);
      }
    }
  }
});

test("RobotFact maps binding and asset fields and derives the slot name from its namespace", () => {
  const fact = structuredClone(fixtures[0].input.robots[0]);
  fact.binding.scout = { lidarSimulationEnabled: false, imageSimulationEnabled: true };
  assert.deepEqual(mapRobotFact(fact), {
    slotId: fact.slotId,
    namespace: fact.namespace,
    kind: fact.kind,
    name: "uav1",
    initialPose: fact.binding.initialPose,
    source: fact.source,
    authoredSimulationSensors: fact.binding.simulationSensors,
    scout: fact.binding.scout,
    visualization: fact.derived.visualization,
  });
  assert.notEqual(fact.name, "uav1", "asset display name is not the ROS identity");
});

test("the authored visualization.sceneModel wins over the legacy scout binding", () => {
  const input = structuredClone(
    fixtures.find((fixture) => fixture.name === "physical-usb-camera").input,
  );
  const scout = input.robots.find((robot) => robot.kind === "scout_mini");
  scout.derived.visualization.sceneModel = "authored_scout";
  scout.binding.scout = { mocapRigidBodyName: "legacy_tracker" };
  const prepared = prepareLayout(mapViewInput(input));
  const layer = prepared.layout.configById["3D!xgc2"].layers["xgc2-urdf-ugv1"];
  assert.equal(layer.framePrefix, "xgc/robots/authored_scout/");
  assert.equal(prepared.layout.configById["3D!xgc2"].layers["xgc2-urdf-ugv1"].label, "ugv1");
  assert.deepEqual(robotViewpoint(mapRobotFact(scout)), {
    id: "xgc/robots/authored_scout/base_link",
    label: "ugv1",
  });
});

test("viewer defaults apply once and parameters override them without replacing Run facts", () => {
  const input = structuredClone(fixtures[0].input);
  delete input.parameters;
  const mapped = mapViewInput(input);
  for (const [key, value] of Object.entries(VIEWER_DEFAULTS)) {
    assert.deepEqual(mapped.parameters[key], value, key);
  }
  input.parameters = { gridSize: 41, markerBackgroundVisible: true, px4ModelScale: 3 };
  const prepared = prepareLayout(mapViewInput(input));
  assert.equal(prepared.layout.configById["3D!xgc2"].layers["xgc2-grid"].size, 41);
  assert.equal(prepared.layout.configById["3D!xgc2"].layers["xgc2-urdf-uav1"].scale, 3);
  assert.equal(prepared.layout.configById["3D!xgc2"].topics["/xgc/scene"].showBackground, true);
  for (const key of [
    "runMode",
    "layoutMode",
    "worldBoundary",
    "cameraImageTopic",
    "visualizationTopics",
  ]) {
    assert.throws(
      () => mapViewInput({ ...input, parameters: { [key]: "override" } }),
      new RegExp(key),
    );
  }
});

test("3D only needs no camera, while every camera layout needs distinct explicit topics", () => {
  const input = structuredClone(fixtures[0].input);
  input.layoutMode = "3d";
  delete input.camera;
  assert.equal(prepareLayout(mapViewInput(input)).layout.layout, "3D!xgc2");
  for (const layoutMode of [
    "camera-ar",
    "3d-camera-ar",
    "camera-ar-3d",
    "3d-above-camera-ar",
    "camera-ar-above-3d",
    "3d-above-camera-ar-plot",
  ]) {
    assert.throws(() => mapViewInput({ ...input, layoutMode }), /camera required/);
  }
  for (const camera of [
    null,
    {},
    { imageTopic: "/camera", infoTopic: "/camera" },
    { imageTopic: "relative", infoTopic: "/info" },
  ]) {
    assert.throws(() => mapViewInput({ ...input, camera }), /camera/);
  }
});

test("the stdin contract refuses unknown members and malformed or absent facts", () => {
  const input = structuredClone(fixtures[0].input);
  assert.throws(
    () => mapViewInput({ ...input, startupInputPath: "x", layoutJson: "x" }),
    /startupInputPath, layoutJson/,
  );
  for (const value of [null, [], "view"]) {
    assert.throws(() => mapViewInput(value), /one JSON object/);
  }
  for (const key of ["layoutMode", "runMode", "visualizationTopics", "robots"]) {
    const value = structuredClone(input);
    delete value[key];
    assert.throws(() => mapViewInput(value), new RegExp(key));
  }
  for (const edit of [
    (v) => (v.runMode = "other"),
    (v) => (v.layoutMode = "other"),
    (v) => (v.worldBoundary = []),
    (v) => (v.parameters = null),
    (v) => (v.visualizationTopics = {}),
    (v) => (v.parameters.gridDivisions = 1.5),
  ]) {
    const value = structuredClone(input);
    edit(value);
    assert.throws(() => prepareLayout(mapViewInput(value)));
  }
});

test("missing or invalid robot layout facts name the offending slot", () => {
  for (const edit of [
    (r) => delete r.binding,
    (r) => delete r.binding.initialPose,
    (r) => (r.binding.initialPose.x = "bad"),
    (r) => delete r.source,
    (r) => (r.binding.simulationSensors = 3),
    (r) => delete r.derived.visualization,
    (r) => delete r.derived.visualization.visuals,
    (r) => (r.namespace = "invalid"),
    (r) => (r.derived.visualization.pathTopic = "invalid topic"),
  ]) {
    const input = structuredClone(fixtures[0].input);
    edit(input.robots[0]);
    assert.throws(() => prepareLayout(mapViewInput(input)), /robot slot uav1:/);
  }
  const input = structuredClone(fixtures[0].input);
  input.robots.push(input.robots[0]);
  assert.throws(() => mapViewInput(input), /robot slot uav1: duplicate slotId/);
});

test("an absent simulationSensors member is the empty authored selection", () => {
  const withEmpty = structuredClone(fixtures[0].input);
  for (const robot of withEmpty.robots) {
    robot.binding.simulationSensors = {};
  }
  const absent = structuredClone(withEmpty);
  for (const robot of absent.robots) {
    delete robot.binding.simulationSensors;
  }
  assert.deepEqual(prepareLayout(mapViewInput(absent)), prepareLayout(mapViewInput(withEmpty)));
});

test("display budgets select display copies in the layout and Plot keeps scientific sources", () => {
  const input = structuredClone(fixtures[1].input);
  input.visualizationTopics[0].maxRateHz = 1;
  input.parameters.plotPaths = ["/venue/reference_cloud.width"];
  input.layoutMode = "3d-above-camera-ar-plot";
  const { layout } = prepareLayout(mapViewInput(input));
  assert(layout.configById["3D!xgc2"].topics["/xgc/display/venue/reference_cloud"]);
  assert.equal(layout.configById["Plot!xgc2-plot"].paths[0].value, "/venue/reference_cloud.width");
});

test("accepts Marker and MarkerArray display copies without inventing pose axes", () => {
  const colliding = structuredClone(fixtures[1].input);
  colliding.visualizationTopics[0].topic = "/xgc/scene";
  assert.throws(() => prepareLayout(mapViewInput(colliding)));
  const source = fixtures[1].input.visualizationTopics[0].topic;
  for (const messageType of ["visualization_msgs/Marker", "visualization_msgs/MarkerArray"]) {
    const input = structuredClone(fixtures[1].input);
    input.visualizationTopics[0].messageType = messageType;
    input.visualizationTopics[0].maxRateHz = 10;
    input.visualizationTopics[0].showPoseAxes = true;
    const topics = prepareLayout(mapViewInput(input)).layout.configById["3D!xgc2"].topics;
    const settings = topics[`/xgc/display${source}`];
    assert.deepEqual(settings, { visible: true });
    assert.equal(topics[source], undefined);
  }
});

test("keeps the Fig. 11 display relay's native marker style", () => {
  const input = structuredClone(fixtures[1].input);
  const prediction = input.visualizationTopics[0];
  Object.assign(prediction, {
    messageType: "nav_msgs/Path",
    role: "prediction",
    displayStyle: "tro-fig11",
    showPoseAxes: true,
    color: "#ff00ffff",
    lineWidth: 0.9,
  });
  const topics = prepareLayout(mapViewInput(input)).layout.configById["3D!xgc2"]
    .topics;
  assert.deepEqual(topics[`/xgc/display${prediction.topic}`], {
    visible: true,
  });
  delete prediction.displayStyle;
  assert.equal(
    prepareLayout(mapViewInput(input)).layout.configById["3D!xgc2"].topics[
      `/xgc/display${prediction.topic}`
    ].lineWidth,
    0.9,
  );
  prediction.displayStyle = "tro-fig11";
  prediction.role = "obstacle";
  assert.throws(
    () => prepareLayout(mapViewInput(input)),
    /tro-fig11 requires a prediction Path/,
  );
});

test("the default UAV history palette follows the eight paper slots in numeric order", () => {
  const input = structuredClone(fixtures[0].input);
  const seed = input.robots[0];
  const colors = ["#0072b2", "#1f7fb8", "#2d8875", "#009e73", "#56b4e9", "#3f7a2d", "#42647f", "#00659e"];
  input.robots = colors.map((_, index) => {
    const robot = structuredClone(seed);
    robot.slotId = `uav${index + 1}`;
    robot.namespace = `/${robot.slotId}`;
    return robot;
  }).reverse();
  const { layout } = prepareLayout(mapViewInput(input));
  for (const [index, color] of colors.entries()) {
    const namespace = `/uav${index + 1}`;
    const gradient = [color + "80", color + "ff"];
    assert.deepEqual(layout.configById["3D!xgc2"].topics[namespace + "/path"].gradient, gradient);
  }
});

test("history parameters keep the author path style and record the send ceiling", () => {
  const input = structuredClone(fixtures[0].input);
  const base = prepareLayout(mapViewInput(input));
  assert.equal(base.parameters.historyMaxRateHz, 2);
  assert.equal(base.parameters.historyVisible, true);
  assert.equal(base.parameters.historyShowPoseAxes, false);
  assert.deepEqual(base.layout.configById["3D!xgc2"].topics["/uav1/path"], {
    visible: true,
    type: "line",
    lineWidth: 0.04,
    gradient: ["#0072b280", "#0072b2ff"],
  });
  input.parameters = { historyLineWidth: 0.12 };
  const adjusted = prepareLayout(mapViewInput(input));
  assert.equal(adjusted.layout.configById["3D!xgc2"].topics["/uav1/path"].lineWidth, 0.12);
  input.robots[0].derived.visualization.pathLineWidthMeters = 0.05;
  // Without explicit historyLineWidth, the robot asset's pathLineWidthMeters default is preserved.
  input.parameters = { historyMaxRateHz: 5, historyShowPoseAxes: true };
  const assetDefault = prepareLayout(mapViewInput(input));
  assert.equal(assetDefault.parameters.historyMaxRateHz, 5);
  assert.deepEqual(assetDefault.layout.configById["3D!xgc2"].topics["/uav1/path"], {
    visible: true,
    type: "line-axes",
    lineWidth: 0.05,
    axisScale: 0.15,
    gradient: ["#0072b280", "#0072b2ff"],
  });
  // Explicit historyLineWidth in viewer parameters overrides robot pathLineWidthMeters cleanly.
  input.parameters = { historyMaxRateHz: 5, historyShowPoseAxes: true, historyLineWidth: 0.012 };
  const shown = prepareLayout(mapViewInput(input));
  assert.equal(shown.parameters.historyMaxRateHz, 5);
  assert.deepEqual(shown.layout.configById["3D!xgc2"].topics["/uav1/path"], {
    visible: true,
    type: "line-axes",
    lineWidth: 0.012,
    axisScale: 0.15,
    gradient: ["#0072b280", "#0072b2ff"],
  });
  assert.equal(shown.layout.configById["3D!xgc2"].topics["/xgc/display/uav1/path"], undefined);
  input.parameters = { historyVisible: false };
  assert.equal(
    prepareLayout(mapViewInput(input)).layout.configById["3D!xgc2"].topics["/uav1/path"],
    undefined,
  );
  input.parameters = { historyMaxRateHz: 0 };
  assert.throws(() => prepareLayout(mapViewInput(input)), /historyMaxRateHz/);
});

test("optional historyColor mutes 3D and AR history trails and rejects invalid hex colors", () => {
  const arFixture = fixtures.find((f) => f.input.layoutMode !== "3d");
  assert.ok(arFixture);
  const robot = arFixture.input.robots[0];
  const arTopic =
    robot.derived.visualization.sceneClass === "fs150"
      ? `${robot.namespace}/ar_path`
      : `${robot.namespace}/${robot.derived.visualization.pathTopic}`;
  const threeTopic = `${robot.namespace}/${robot.derived.visualization.pathTopic}`;

  // Omitted / null retains the per-robot palette gradient on both 3D and AR.
  const omitted = structuredClone(arFixture.input);
  const baseLayout = prepareLayout(mapViewInput(omitted)).layout;
  omitted.parameters = { ...(omitted.parameters || {}), historyColor: null };
  const nullLayout = prepareLayout(mapViewInput(omitted)).layout;
  assert.deepEqual(nullLayout.configById["3D!xgc2"].topics[threeTopic].gradient, baseLayout.configById["3D!xgc2"].topics[threeTopic].gradient);
  assert.deepEqual(nullLayout.configById["Image!xgc2-camera-ar"].topics[arTopic].gradient, baseLayout.configById["Image!xgc2-camera-ar"].topics[arTopic].gradient);

  // Valid #rrggbb (normalized to lowercase) applies translucent 38..80 fade and explicit width on 3D + AR.
  const muted = structuredClone(arFixture.input);
  muted.robots[0].derived.visualization.pathLineWidthMeters = 0.05;
  muted.parameters = { ...(muted.parameters || {}), historyColor: "#7A8B9C", historyLineWidth: 0.012 };
  const prepared = prepareLayout(mapViewInput(muted));
  assert.equal(prepared.parameters.historyColor, "#7a8b9c");
  for (const [panelId, topicName] of [
    ["3D!xgc2", threeTopic],
    ["Image!xgc2-camera-ar", arTopic],
  ]) {
    assert.deepEqual(prepared.layout.configById[panelId].topics[topicName], {
      visible: true,
      type: "line",
      lineWidth: 0.012,
      gradient: ["#7a8b9c38", "#7a8b9c80"],
    });
  }

  // Invalid historyColor inputs are rejected cleanly.
  for (const invalid of ["", "#7a8", "#7a8b9c80", "grey", "7a8b9c", [0.5, 0.5, 0.5, 1], 123]) {
    const bad = structuredClone(arFixture.input);
    bad.parameters = { ...(bad.parameters || {}), historyColor: invalid };
    assert.throws(() => prepareLayout(mapViewInput(bad)), /invalid historyColor/);
  }
});

test("robotNamespace selects that robot palette and explicit color still wins", () => {
  const palette = ["#1d6cd4", "#ffaa00", "#aaaa00", "#aa00ff", "#00aa00", "#ff0000", "#be7879"];
  const input = structuredClone(fixtures[0].input);
  input.layoutMode = "3d";
  delete input.camera;
  input.parameters = { uavPalette: palette, gridColor: "#9e9e9e" };
  const seed = input.robots[0];
  input.robots = palette.map((_, index) => {
    const robot = structuredClone(seed);
    const slot = index + 1;
    robot.slotId = `uav${slot}`;
    robot.namespace = `/uav${slot}`;
    robot.name = `Fixture uav${slot}`;
    return robot;
  });
  const scout = structuredClone(seed);
  scout.slotId = "ugv1";
  scout.namespace = "/ugv1";
  scout.kind = "scout_mini";
  scout.name = "Fixture ugv1";
  input.robots.push(scout);
  const declared = (topic, messageType, role, extra) => ({
    topic,
    messageType,
    role,
    expectedFrame: "world",
    visible3d: true,
    visibleAr: false,
    ...extra,
  });
  input.visualizationTopics = [
    declared("/venue/reference_cloud", "sensor_msgs/PointCloud2", "semantic", {
      color: "#2196f3e6",
    }),
    declared("/venue/uncolored_cloud", "sensor_msgs/PointCloud2", "semantic", {}),
    declared("/drone_9/grid", "sensor_msgs/PointCloud2", "obstacle", {
      paletteAlpha: "ff",
      pointSize: 0.1,
      pointSizeMode: "world",
      pointShape: "square",
    }),
    ...palette.map((_, index) =>
      declared(`/drone_${index}/grid`, "sensor_msgs/PointCloud2", "obstacle", {
        robotNamespace: `/uav${index + 1}`,
        paletteAlpha: "b3",
        pointSize: 0.1,
        pointSizeMode: "world",
        pointShape: "square",
      }),
    ),
    declared("/drone_0/grid_explicit", "sensor_msgs/PointCloud2", "obstacle", {
      robotNamespace: "/uav1",
      paletteAlpha: "ff",
      color: "#ff550099",
      pointSize: 0.1,
      pointSizeMode: "world",
      pointShape: "square",
    }),
    declared("/drone_2/plan", "nav_msgs/Path", "prediction", {
      robotNamespace: "/uav3",
      lineWidth: 0.07,
      color: "#123456ff",
      paletteAlpha: "ee",
    }),
    declared("/drone_2/poses", "geometry_msgs/PoseArray", "prediction", {
      robotNamespace: "/uav3",
      paletteAlpha: "ee",
    }),
    declared("/drone_2/poses_plain", "geometry_msgs/PoseArray", "prediction", {
      robotNamespace: "/uav3",
      showPoseAxes: false,
    }),
    declared("/drone_2/markers", "visualization_msgs/Marker", "prediction", {
      robotNamespace: "/uav3",
      showPoseAxes: true,
      lineWidth: 0.04,
    }),
    declared("/drone_2/native_markers", "visualization_msgs/MarkerArray", "prediction", {
      robotNamespace: "/uav3",
      paletteAlpha: "ee",
    }),
    declared("/drone_2/controls", "visualization_msgs/Marker", "semantic", {
      robotNamespace: "/uav3",
      showPoseAxes: true,
    }),
    declared("/drone_2/grid_occ", "nav_msgs/OccupancyGrid", "obstacle", {
      robotNamespace: "/uav3",
    }),
    declared("/ugv1/scan", "sensor_msgs/PointCloud2", "obstacle", {
      robotNamespace: "/ugv1",
      paletteAlpha: "ff",
    }),
    declared("/hidden/grid", "sensor_msgs/PointCloud2", "obstacle", {
      robotNamespace: "/uav1",
      visible3d: false,
    }),
  ];
  const topics = prepareLayout(mapViewInput(input)).layout.configById["3D!xgc2"].topics;
  assert.equal(topics["/venue/reference_cloud"].flatColor, "#2196f3e6");
  assert.equal(topics["/venue/uncolored_cloud"].flatColor, "#8f8f8f99");
  assert.equal(topics["/drone_9/grid"].flatColor, "#3399ffb3");
  palette.forEach((color, index) => {
    const cloud = topics[`/drone_${index}/grid`];
    assert.equal(cloud.flatColor, `${color}b3`);
    assert.equal(cloud.pointSize, 0.1);
    assert.equal(cloud.pointSizeMode, "world");
    assert.equal(cloud.pointShape, "square");
    assert.deepEqual(topics[`/uav${index + 1}/path`].gradient, [`${color}80`, `${color}ff`]);
  });
  assert.equal(topics["/drone_0/grid_explicit"].flatColor, "#ff550099");
  assert.equal(topics["/drone_2/plan"], undefined);
  assert.deepEqual(topics["/xgc/display/drone_2/plan"], {
    visible: true,
    type: "line",
    lineWidth: 0.07,
    gradient: ["#123456ff", "#123456ff"],
  });
  assert.deepEqual(topics["/xgc/display/drone_2/poses"], {
    visible: true,
    type: "line",
    gradient: [`${palette[2]}80`, `${palette[2]}ee`],
  });
  assert.equal(topics["/xgc/display/drone_2/poses_plain"].type, "line");
  assert.equal(topics["/drone_2/markers"], undefined);
  assert.deepEqual(topics["/xgc/display/drone_2/markers"], {
    visible: true,
    color: `${palette[2]}ff`,
    lineWidth: 0.04,
    showPoints: false,
    showOutlines: false,
  });
  assert.deepEqual(topics["/xgc/display/drone_2/native_markers"], {
    visible: true,
    color: `${palette[2]}ee`,
    lineWidth: 0.04,
    showPoints: false,
    showOutlines: false,
  });
  assert.deepEqual(topics["/drone_2/controls"], { visible: true });
  assert.deepEqual(topics["/drone_2/grid_occ"], { visible: true });
  assert.equal(topics["/ugv1/scan"].flatColor, "#cbab01ff");
  assert.equal(topics["/hidden/grid"].visible, true);
  assert.equal(topics["/hidden/grid"].flatColor, "#1d6cd4ff");
  assert.equal(
    prepareLayout(mapViewInput(input)).layout.configById["3D!xgc2"].layers["xgc2-grid"].color,
    "#9e9e9e",
  );
  input.visualizationTopics[0].robotNamespace = "/missing";
  assert.throws(() => prepareLayout(mapViewInput(input)), /robot namespace/);
  input.visualizationTopics[0].robotNamespace = "/uav1";
  input.visualizationTopics[0].paletteAlpha = "xyz";
  assert.throws(() => prepareLayout(mapViewInput(input)), /palette alpha/);
});

test("obstacle projection stays in 3D and physical augmented views keep the tint", () => {
  const input = structuredClone(
    fixtures.find((fixture) => fixture.name === "physical-usb-camera").input,
  );
  const layout = prepareLayout(mapViewInput(input)).layout;
  assert.equal(
    input.visualizationTopics.find((topic) => topic.topic === "/venue/obstacles").visibleAr,
    false,
  );
  assert.equal(layout.configById["3D!xgc2"].topics["/venue/obstacles"].flatColor, "#3399ffb3");
  assert.equal(layout.configById["3D!xgc2"].topics["/venue/obstacles"].color, undefined);
  const augmented = layout.configById["Image!xgc2-camera-ar"].topics["/venue/obstacles"];
  assert.equal(augmented.color, "#ff801a66");
  assert.equal(augmented.flatColor, "#3399ffb3");
  assert.equal(layout.configById["3D!xgc2"].topics["/robot_0/plan"], undefined);
  assert.equal(
    layout.configById["Image!xgc2-camera-ar"].topics["/xgc/display/robot_0/plan"].type,
    "line",
  );
});

test("prediction pose axes follow an explicit declaration, otherwise the panel flag", () => {
  const input = structuredClone(fixtures[1].input);
  for (const topic of input.visualizationTopics) {
    delete topic.maxRateHz;
  }
  const prepared = prepareLayout(mapViewInput(input));
  assert.equal(prepared.parameters.predictionMaxRateHz, 2);
  assert.equal(prepared.parameters.predictionShowPoseAxes, false);
  const topics = prepared.layout.configById["3D!xgc2"].topics;
  for (const topic of input.visualizationTopics) {
    if (topic.role !== "prediction" || !topic.visible3d) {
      continue;
    }
    const settings = topics[`/xgc/display${topic.topic}`];
    assert.ok(settings, topic.topic);
    assert.equal(topics[topic.topic], undefined, topic.topic);
    if (["nav_msgs/Path", "geometry_msgs/PoseArray"].includes(topic.messageType)) {
      assert.equal(settings.type, "line", topic.topic);
      assert.equal(settings.axisScale, undefined, topic.topic);
    }
    if (topic.messageType.startsWith("visualization_msgs/")) {
      assert.equal(settings.type, undefined, topic.topic);
      assert.equal(settings.axisScale, undefined, topic.topic);
    }
  }
  assert.ok(topics["/robot_0/private_map"]);
  assert.equal(topics["/xgc/display/robot_0/private_map"], undefined);
  input.parameters = { predictionShowPoseAxes: true };
  const panelAxes = prepareLayout(mapViewInput(input)).layout.configById["3D!xgc2"].topics[
    "/xgc/display/robot_0/plan"
  ];
  assert.equal(panelAxes.type, "line-axes");
  assert.equal(panelAxes.axisScale, 0.15);
  const panelPoses = prepareLayout(mapViewInput(input)).layout.configById["3D!xgc2"].topics;
  const poseArray = input.visualizationTopics.find(
    (topic) => topic.role === "prediction" && topic.messageType === "geometry_msgs/PoseArray",
  );
  if (poseArray) {
    assert.equal(panelPoses[`/xgc/display${poseArray.topic}`].type, "line-axes");
  }
  const marker = input.visualizationTopics.find(
    (topic) => topic.role === "prediction" && topic.messageType.startsWith("visualization_msgs/"),
  );
  if (marker) {
    const markerSettings = panelPoses[`/xgc/display${marker.topic}`];
    assert.equal(markerSettings.type, undefined);
    assert.equal(markerSettings.axisScale, undefined);
  }
  input.parameters = { predictionShowPoseAxes: false };
  input.visualizationTopics.find((topic) => topic.topic === "/robot_0/plan").showPoseAxes = true;
  const explicit = prepareLayout(mapViewInput(input)).layout.configById["3D!xgc2"].topics[
    "/xgc/display/robot_0/plan"
  ];
  assert.equal(explicit.type, "line-axes");
  assert.equal(explicit.axisScale, 0.15);
  input.parameters = { predictionShowPoseAxes: true };
  input.visualizationTopics.find((topic) => topic.topic === "/robot_0/plan").showPoseAxes = false;
  const hidden = prepareLayout(mapViewInput(input)).layout.configById["3D!xgc2"].topics[
    "/xgc/display/robot_0/plan"
  ];
  assert.equal(hidden.type, "line");
  assert.equal(hidden.axisScale, undefined);
  input.parameters = { predictionMaxRateHz: 0 };
  assert.throws(() => prepareLayout(mapViewInput(input)), /predictionMaxRateHz/);
});

test("the frozen world boundary participates in camera framing when requested", () => {
  const input = structuredClone(fixtures[0].input);
  input.parameters = { frameWorldBoundary: true };
  input.worldBoundary = {
    controlBounds: { xMin: -100, xMax: 100, yMin: 20, yMax: 60, zMin: 0, zMax: 30 },
    groundZ: 2,
  };
  const three = prepareLayout(mapViewInput(input)).layout.configById["3D!xgc2"];
  assert.deepEqual(three.layers["xgc2-grid"].position, [0, 40, 2]);
  assert.ok(
    three.cameraState.distance > 100,
    "the camera includes the large boundary, not just one robot",
  );
  input.worldBoundary = null;
  assert.deepEqual(
    prepareLayout(mapViewInput(input)).layout.configById["3D!xgc2"].layers["xgc2-grid"].position,
    [0, 0, 0],
  );
});

test("explicit initial world view frames content independently of the scientific fence", () => {
  const input = {
    layoutMode: "3d",
    runMode: "simulation",
    robots: [],
    visualizationTopics: [],
    worldBoundary: {
      controlBounds: { xMin: -240, xMax: 240, yMin: -240, yMax: 240, zMin: 0.2, zMax: 96 },
      groundZ: 0,
    },
    parameters: { frameWorldBoundary: true },
  };
  const make = () => prepareLayout(mapViewInput(input)).layout.configById["3D!xgc2"];
  const wide = make();
  const bounds = { xMin: -50, xMax: 90, yMin: -65, yMax: 60, zMin: 8, zMax: 83 };
  input.parameters.initialViewBounds = bounds;
  const focused = make();
  assert.deepEqual(focused.cameraState.targetOffset, [20, -2.5, 45.5]);
  assert.ok(focused.cameraState.distance < wide.cameraState.distance / 2);
  assert.deepEqual(focused.layers, wide.layers);
  for (const invalid of [
    { ...bounds, xMax: -50 },
    { ...bounds, zMin: Infinity },
    { ...bounds, extra: 0 },
    [1, 2, 3],
  ]) {
    input.parameters.initialViewBounds = invalid;
    assert.throws(make, /initialViewBounds/);
  }
});

test("camera-ar layoutMode produces a full-screen AR camera panel with zero 3D split", () => {
  const arFixture = fixtures.find((f) => f.input.layoutMode !== "3d");
  assert.ok(arFixture);
  const input = structuredClone(arFixture.input);
  input.layoutMode = "camera-ar";
  input.parameters = {
    ...input.parameters,
    sceneNamespace: "/xgc_scene",
    obstacleSceneVisible: true,
    obstacleSceneColor: [0.0273, 0.2159, 0.6376, 1.0],
    historyColor: "#5b8fb9",
    historyLineWidth: 0.012,
  };
  const splitInput = structuredClone(input);
  splitInput.layoutMode = "3d-above-camera-ar";

  const arOnly = prepareLayout(mapViewInput(input)).layout;
  const split = prepareLayout(mapViewInput(splitInput)).layout;

  assert.equal(arOnly.layout, "Image!xgc2-camera-ar");
  assert.deepEqual(Object.keys(arOnly.configById), ["Image!xgc2-camera-ar"]);
  assert.equal(arOnly.configById["3D!xgc2"], undefined);

  const panel = arOnly.configById["Image!xgc2-camera-ar"];
  assert.deepEqual(panel, split.configById["Image!xgc2-camera-ar"]);
  assert.equal(panel.imageMode.imageTopic, input.camera.imageTopic);
  assert.equal(panel.imageMode.calibrationTopic, input.camera.infoTopic);
  assert.deepEqual(panel.scene.obstacleScene, {
    namespace: "/xgc_scene",
    opacity: 0.4,
    color: [0.0273, 0.2159, 0.6376, 0.4],
  });
  assert.equal(panel.topics["/xgc/scene_ar"].visible, true);
  assert.equal(panel.topics["/xgc/world_boundary_walls_ar"].visible, true);
  const pathTopic = Object.keys(panel.topics).find(
    (name) => name.endsWith("/path") || name.endsWith("/ar_path"),
  );
  assert.ok(pathTopic, "expected robot AR path topic");
  assert.deepEqual(panel.topics[pathTopic].gradient, ["#5b8fb938", "#5b8fb980"]);
  assert.equal(panel.topics[pathTopic].lineWidth, 0.012);
});

test("stdin is one JSON object of at most 8 MiB", () => {
  const program = path.resolve(__dirname, "../launcher/prepare-layout.cjs");
  const json = JSON.stringify(fixtures[0].input);
  const run = (input) =>
    spawnSync(process.execPath, [program], {
      input,
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: 5000,
    });
  const exact = run(json + " ".repeat(8 * 1024 * 1024 - Buffer.byteLength(json)));
  assert.equal(exact.status, 0, exact.stderr);
  assert.deepEqual(JSON.parse(exact.stdout).layout, fixtures[0].layout);
  const oversized = run(json + " ".repeat(8 * 1024 * 1024 + 1 - Buffer.byteLength(json)));
  assert.notEqual(oversized.status, 0);
  assert.match(oversized.stderr, /view input exceeds 8 MiB/);
  for (const input of ["", "[]", json + json, "{"]) {
    assert.notEqual(run(input).status, 0, input.slice(0, 30));
  }
});
