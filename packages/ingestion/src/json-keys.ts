/**
 * Returns the first object key that appears twice in the same object of a JSON text, or null.
 * `JSON.parse` silently keeps the last of two equal keys, which would let one row say two different
 * things (PD1). The input must already be valid JSON (call this after JSON.parse succeeded).
 */
export function findDuplicateKey(json: string): string | null {
  const stack: Array<Set<string> | null> = []; // null marks an array
  let expectKey = false;
  for (let i = 0; i < json.length; i++) {
    const c = json.charCodeAt(i);
    if (c === 0x22) {
      let j = i + 1;
      let escaped = false;
      for (;;) {
        const d = json.charCodeAt(j);
        if (d === 0x5c) {
          escaped = true;
          j += 2;
          continue;
        }
        if (d === 0x22) break;
        j++;
      }
      const top = stack[stack.length - 1];
      if (top && expectKey) {
        const raw = json.slice(i, j + 1);
        const key = escaped ? (JSON.parse(raw) as string) : raw.slice(1, -1);
        if (top.has(key)) return key;
        top.add(key);
        expectKey = false;
      }
      i = j;
    } else if (c === 0x7b) {
      stack.push(new Set());
      expectKey = true;
    } else if (c === 0x5b) {
      stack.push(null);
      expectKey = false;
    } else if (c === 0x7d || c === 0x5d) {
      stack.pop();
      expectKey = false;
    } else if (c === 0x2c) {
      expectKey = Boolean(stack[stack.length - 1]);
    }
  }
  return null;
}
