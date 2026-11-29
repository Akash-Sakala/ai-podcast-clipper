"use client";

import { useLayoutEffect, useRef } from "react";

/**
 * A ref that always holds the latest `value`, for event listeners and timers set up once
 * that must see the current props (a paste handler, a keyboard shortcut, a poll). Updated
 * after each render, before effects run, never during render.
 */
export function useLatest<T>(value: T) {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}
