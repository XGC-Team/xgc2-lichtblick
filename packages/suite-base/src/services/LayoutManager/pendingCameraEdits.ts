// SPDX-License-Identifier: MPL-2.0

// Renderer motion is local until the settled camera is handed to the layout provider.
// Notify only when the first panel starts or the last panel finishes.
const movingPanels = new Set<{ current: boolean }>();
const listeners = new Set<() => void>();

export function hasPendingCameraEdits(): boolean {
  return movingPanels.size > 0;
}

export function setCameraEditPending(
  panel: { current: boolean },
  pending: boolean,
): void {
  if (panel.current === pending) {
    return;
  }
  const previouslyPending = hasPendingCameraEdits();
  panel.current = pending;
  if (pending) {
    movingPanels.add(panel);
  } else {
    movingPanels.delete(panel);
  }
  if (previouslyPending !== hasPendingCameraEdits()) {
    for (const listener of listeners) {
      listener();
    }
  }
}

export function subscribePendingCameraEdits(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
