/** @jest-environment jsdom */
// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0
import { act, render } from "@testing-library/react";
import { useContext } from "react";

import Log from "@lichtblick/log";
import { StudioLogsSettingsContext } from "@lichtblick/suite-base/context/StudioLogsSettingsContext";

import { StudioLogsSettingsProvider } from "./StudioLogsSettingsProvider";

const mockGet = jest.fn().mockReturnValue({ globalLevel: "warn", disabledChannels: [] });
const mockCommit = jest.fn().mockResolvedValue({});
jest.mock("@lichtblick/suite-base/services/persistence/ManagedPersistence", () => ({
  getManagedDocumentStore: () => ({ get: mockGet, commit: mockCommit }),
}));
beforeEach(() => {
  mockGet.mockClear();
  mockCommit.mockClear();
});
it("loads managed log preferences without creating a second browser copy", () => {
  const write = jest.spyOn(Storage.prototype, "setItem");
  const view = render(
    <StudioLogsSettingsProvider>
      <div />
    </StudioLogsSettingsProvider>,
  );
  expect(mockGet).toHaveBeenCalledWith("workspace", "log-settings");
  expect(mockCommit).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  view.unmount();
});
it("skips duplicate managed commits when settings are unchanged (H4-4)", () => {
  let setGlobalLevel: ((level: "warn" | "error") => void) | undefined;
  function Probe() {
    const store = useContext(StudioLogsSettingsContext);
    setGlobalLevel = (level) => {
      store?.getState().setGlobalLevel(level);
    };
    return <div />;
  }
  const view = render(
    <StudioLogsSettingsProvider>
      <Probe />
    </StudioLogsSettingsProvider>,
  );
  // Setting the already-loaded globalLevel ("warn") emits zero managed commits:
  act(() => {
    setGlobalLevel?.("warn");
  });
  expect(mockCommit).not.toHaveBeenCalled();

  // Changing to a distinct level commits once; repeating it does not commit again:
  act(() => {
    setGlobalLevel?.("error");
  });
  expect(mockCommit).toHaveBeenCalledTimes(1);
  act(() => {
    setGlobalLevel?.("error");
  });
  expect(mockCommit).toHaveBeenCalledTimes(1);
  view.unmount();
});
it("allows retrying a log settings commit after a rejected save (P2-4)", async () => {
  const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  mockCommit.mockRejectedValueOnce(new Error("transient network error"));
  let setGlobalLevel: ((level: "warn" | "error") => void) | undefined;
  function Probe() {
    const store = useContext(StudioLogsSettingsContext);
    setGlobalLevel = (level) => {
      store?.getState().setGlobalLevel(level);
    };
    return <div />;
  }
  const view = render(
    <StudioLogsSettingsProvider>
      <Probe />
    </StudioLogsSettingsProvider>,
  );
  await act(async () => {
    setGlobalLevel?.("error");
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(mockCommit).toHaveBeenCalledTimes(1);
  // Repeating the same selection after failure MUST retry because it was never acknowledged:
  await act(async () => {
    setGlobalLevel?.("error");
    await Promise.resolve();
  });
  expect(mockCommit).toHaveBeenCalledTimes(2);
  view.unmount();
  errSpy.mockRestore();
});

it("publishes the final channel flags and global level in a single edit", async () => {
  const channel = Log.getLogger("settings-edit");
  mockGet.mockReturnValueOnce({
    globalLevel: "debug",
    disabledChannels: [channel.name()],
  });
  function Probe() {
    const store = useContext(StudioLogsSettingsContext);
    return (
      <button onClick={() => store?.getState().setGlobalLevel("info")}>
        apply
      </button>
    );
  }
  const view = render(
    <StudioLogsSettingsProvider>
      <Probe />
    </StudioLogsSettingsProvider>,
  );
  await act(async () => {
    view.getByText("apply").click();
  });
  expect(mockCommit).toHaveBeenCalledTimes(1);
  expect(mockCommit).toHaveBeenCalledWith([
    {
      family: "workspace",
      key: "log-settings",
      value: { globalLevel: "info", disabledChannels: [] },
    },
  ]);
});

it("keeps default preferences implicit on a no-op first selection", () => {
  mockGet.mockReturnValueOnce(undefined);
  function Probe() {
    const store = useContext(StudioLogsSettingsContext);
    const state = store!.getState();
    return (
      <button onClick={() => state.setGlobalLevel(state.globalLevel)}>
        apply
      </button>
    );
  }
  const view = render(
    <StudioLogsSettingsProvider>
      <Probe />
    </StudioLogsSettingsProvider>,
  );
  act(() => {
    view.getByText("apply").click();
  });
  expect(mockCommit).not.toHaveBeenCalled();
});
