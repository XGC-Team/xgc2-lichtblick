// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

/** Compare parsed JSON. Object key order is immaterial; array positions and all values count. */
export function equalJsonValues(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  if (
    left == undefined ||
    right == undefined ||
    typeof left !== "object" ||
    typeof right !== "object"
  ) {
    return false;
  }
  if (Array.isArray(left)) {
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value: unknown, index) => equalJsonValues(value, right[index]))
    );
  }
  if (Array.isArray(right)) {
    return false;
  }
  const keys = Object.keys(left);
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(b, key) && equalJsonValues(a[key], b[key]))
  );
}
