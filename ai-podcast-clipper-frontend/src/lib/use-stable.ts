"use client";

import { useState } from "react";

/**
 * Returns the previous reference while `value` is deeply equal to it (compared as
 * JSON). A poll hands back fresh objects every time; this keeps unchanged parts
 * referentially stable so memoised children skip re-rendering.
 */
export function useStable<T>(value: T): T {
  const [stable, setStable] = useState(value);
  // React's "adjust state while rendering": a changed value is taken at once, in this render.
  if (stable !== value && JSON.stringify(stable) !== JSON.stringify(value)) {
    setStable(value);
    return value;
  }
  return stable;
}
