/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)
// SPDX-License-Identifier: MPL-2.0

import { act, render } from "@testing-library/react";
import { Map as LeafMap } from "leaflet";

import type { PanelExtensionContext } from "@lichtblick/suite";

import MapPanel from "./MapPanel";

let mockPanelWidth = 200;
jest.mock("react-resize-detector", () => ({
  useResizeDetector: () => ({ width: mockPanelWidth, height: 150 }),
}));

it("saves a settled map view once, keeps it across edits and ignores preview and resize", () => {
  const setView = jest.spyOn(LeafMap.prototype, "setView");
  const save = jest.fn();
  const settings = jest.fn<
    void,
    Parameters<PanelExtensionContext["updatePanelSettingsEditor"]>
  >();
  const context = {
    initialState: { center: { lat: 2, lon: 5 }, zoomLevel: 4 },
    watch: jest.fn(),
    subscribe: jest.fn(),
    unsubscribeAll: jest.fn(),
    updatePanelSettingsEditor: settings,
    saveState: save,
  } as unknown as PanelExtensionContext;
  const view = render(<MapPanel context={context} />);
  const map = setView.mock.instances[0]!;
  save.mockClear();
  act(() => {
    map.fire("move");
    context.onRender?.({ previewTime: 1 }, jest.fn());
  });
  expect(save).not.toHaveBeenCalled();
  act(() => {
    map.setView([4, 9], 6, { animate: false });
  });
  const viewport = { center: { lat: 4, lon: 9 }, zoomLevel: 6 };
  expect(save.mock.calls).toEqual([[viewport]]);
  act(() => {
    settings.mock.lastCall?.[0].actionHandler?.({
      action: "update",
      payload: {
        path: ["general", "layer"],
        input: "select",
        value: "satellite",
      },
    });
  });
  expect(save).toHaveBeenLastCalledWith(
    expect.objectContaining({ ...viewport, layer: "satellite" }),
  );
  save.mockClear();
  // Leaflet's size invalidation emits moveend and can round the former center.
  jest
    .spyOn(map, "invalidateSize")
    .mockImplementation(() => map.setView([4.00001, 9], 6));
  mockPanelWidth += 20;
  view.rerender(<MapPanel context={context} />);
  expect(save).not.toHaveBeenCalled();
});
