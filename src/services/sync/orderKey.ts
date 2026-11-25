/** 同步文档 v1 的 base62 排序键，基于 CC0 的 fractional-indexing 参考算法。 */

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const ZERO = '0';
const LAST = 'z';
const MIN_INTEGER = 'A' + ZERO.repeat(26);

function integerLength(head: string): number {
  if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 'a'.charCodeAt(0) + 2;
  if (head >= 'A' && head <= 'Z') return 'Z'.charCodeAt(0) - head.charCodeAt(0) + 2;
  return 0;
}

/** 校验整数头、字符表、保留键和小数部分，供远端文档校验使用。 */
export function isValidOrderKey(key: unknown): key is string {
  if (typeof key !== 'string' || key === MIN_INTEGER || /[^0-9A-Za-z]/.test(key)) return false;
  const length = integerLength(key.charAt(0));
  return length > 0 && key.length >= length && (key.length === length || !key.endsWith(ZERO));
}

function assertBounds(left: string | null, right: string | null): void {
  if ((left !== null && !isValidOrderKey(left)) || (right !== null && !isValidOrderKey(right))) {
    throw new RangeError('Invalid order key.');
  }
  if (left !== null && right !== null && left >= right) {
    throw new RangeError('Order key bounds must be increasing.');
  }
}

function shiftInteger(integer: string, step: 1 | -1): string | null {
  const fill = step === 1 ? ZERO : LAST;
  let suffix = '';
  for (let i = integer.length - 1; i >= 1; i--) {
    const digit = DIGITS.indexOf(integer.charAt(i)) + step;
    if (digit >= 0 && digit < DIGITS.length) return integer.slice(0, i) + DIGITS[digit] + suffix;
    suffix += fill;
  }

  const head = integer.charAt(0);
  if (head === 'Z' && step === 1) return 'a0';
  if (head === 'a' && step === -1) return 'Zz';
  const nextHead = String.fromCharCode(head.charCodeAt(0) + step);
  const length = integerLength(nextHead);
  return length === 0 ? null : nextHead + fill.repeat(length - 1);
}

function fractionMidpoint(left: string, right: string | null): string {
  // 用隐含的零补齐左界。迭代处理长公共前缀和连续的最大数字，避免长键耗尽调用栈。
  let shared = 0;
  if (right !== null) {
    while ((left[shared] ?? ZERO) === right[shared]) shared++;
  }
  const low = DIGITS.indexOf(left[shared] ?? ZERO);
  const high = right === null ? DIGITS.length : DIGITS.indexOf(right.charAt(shared));
  const prefix = right?.slice(0, shared) ?? '';
  if (high - low > 1) return prefix + DIGITS[Math.round((low + high) / 2)];
  if (right !== null && right.length > shared + 1) return right.slice(0, shared + 1);

  let next = shared + 1;
  while (left[next] === LAST) next++;
  const digit = DIGITS.indexOf(left[next] ?? ZERO);
  return prefix + DIGITS[low] + left.slice(shared + 1, next) + DIGITS[Math.round((digit + DIGITS.length) / 2)];
}

function generateKey(left: string | null, right: string | null): string {
  if (left === null) {
    if (right === null) return 'a0';
    const integer = right.slice(0, integerLength(right.charAt(0)));
    if (integer === MIN_INTEGER) return integer + fractionMidpoint('', right.slice(integer.length));
    if (integer !== right) return integer;
    const previous = shiftInteger(integer, -1)!;
    // Q-019：保留的最小整数用作前缀时可加小数部分，保证生成的键仍然合法。
    return previous === MIN_INTEGER ? MIN_INTEGER + 'V' : previous;
  }

  const integer = left.slice(0, integerLength(left.charAt(0)));
  const fraction = left.slice(integer.length);
  if (right === null) return shiftInteger(integer, 1) ?? integer + fractionMidpoint(fraction, null);

  const rightInteger = right.slice(0, integerLength(right.charAt(0)));
  if (rightInteger === integer) return integer + fractionMidpoint(fraction, right.slice(rightInteger.length));
  const next = shiftInteger(integer, 1);
  return next !== null && next < right ? next : integer + fractionMidpoint(fraction, null);
}

/** 在开区间生成一个有效键。null 表示无界，无效或逆序的边界抛出 RangeError。 */
export function keyBetween(left: string | null, right: string | null): string {
  assertBounds(left, right);
  return generateKey(left, right);
}

/** 批量生成严格递增的键。有界区间按中点二分，开放区间逐个扩展。 */
export function keysBetween(left: string | null, right: string | null, count: number): string[] {
  assertBounds(left, right);
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('Invalid order key count.');
  const keys = new Array<string>(count);
  if (right === null) {
    for (let i = 0; i < count; i++) {
      left = generateKey(left, null);
      keys[i] = left;
    }
  } else if (left === null) {
    for (let i = count - 1; i >= 0; i--) {
      right = generateKey(null, right);
      keys[i] = right;
    }
  } else {
    const fill = (from: string, to: string, start: number, end: number) => {
      if (start >= end) return;
      const index = start + Math.floor((end - start) / 2);
      const key = generateKey(from, to);
      keys[index] = key;
      fill(from, key, start, index);
      fill(key, to, index + 1, end);
    };
    fill(left, right, 0, count);
  }
  return keys;
}
