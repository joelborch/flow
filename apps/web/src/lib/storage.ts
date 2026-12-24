// Browser storage is optional: private mode denies it, quotas fill up, and
// nothing in the app depends on it. A denied read answers null, and a denied
// write is dropped, reported only to a caller that wants to know.
type Area = "localStorage" | "sessionStorage";

export function readStored(area: Area, key: string): string | null {
  try {
    return globalThis[area].getItem(key);
  } catch {
    return null;
  }
}

/** Keep a value, or drop the key when it is null. Returns whether that worked. */
export function writeStored(area: Area, key: string, value: string | null): boolean {
  try {
    if (value === null) globalThis[area].removeItem(key);
    else globalThis[area].setItem(key, value);
    return true;
  } catch {
    return false;
  }
}
