/** CR, LF and other control characters (tab only where `allowTab`). */
export function hasControl(value: string, allowTab = false): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if ((c < 32 && !(allowTab && c === 9)) || c === 127) return true;
  }
  return false;
}

/** Throw `<label> must not contain control characters` when it does. */
export function noControl(label: string, value: string, allowTab = false) {
  if (hasControl(value, allowTab)) {
    throw new Error(`${label} must not contain control characters`);
  }
}
