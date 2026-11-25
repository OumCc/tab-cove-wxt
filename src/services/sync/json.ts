/** 比较同步内容中的 JSON 值，保留数组位置的语义。 */

/** 对象键顺序无关，值为 undefined 的属性视为缺失。数组逐项比较。 */
export function jsonEqual(a: unknown, b: unknown): boolean {
  const pending: [unknown, unknown][] = [[a, b]];
  while (pending.length > 0) {
    const [left, right] = pending.pop()!;
    if (left === right) continue;
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;

    if (Array.isArray(left) || Array.isArray(right)) {
      if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
      for (let i = 0; i < left.length; i++) {
        if (left[i] !== right[i]) pending.push([left[i], right[i]]);
      }
      continue;
    }

    const leftEntries = Object.entries(left).filter(([, value]) => value !== undefined);
    const rightEntries = Object.entries(right).filter(([, value]) => value !== undefined);
    if (leftEntries.length !== rightEntries.length) return false;
    const rightObject = right as Record<string, unknown>;
    for (const [key, value] of leftEntries) {
      if (!Object.hasOwn(rightObject, key)) return false;
      if (value !== rightObject[key]) pending.push([value, rightObject[key]]);
    }
  }
  return true;
}
