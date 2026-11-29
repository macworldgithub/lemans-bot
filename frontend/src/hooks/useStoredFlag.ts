import { useState } from 'react';

/** A per-browser on/off setting. Falls back to `initial` when storage is blocked or empty. */
export function useStoredFlag(key: string, initial: boolean) {
  const [value, setValue] = useState(() => {
    try {
      const stored = localStorage.getItem(key);
      return stored === null ? initial : stored === '1';
    } catch {
      return initial;
    }
  });
  const set = (next: boolean) => {
    setValue(next);
    try {
      localStorage.setItem(key, next ? '1' : '0');
    } catch {
      // storage blocked: the setting lasts until the page is closed
    }
  };
  return [value, set] as const;
}
