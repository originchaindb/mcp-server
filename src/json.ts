/**
 * JSON numbers without silent rounding. JavaScript holds a number as a double, so
 * a BIGINT such as 9007199254740993 would be parsed, and printed again, as
 * 9007199254740992.
 */

const NUMBER = /[-+.eE\d]+/y;

/** A decimal number's sign, significant digits and exponent, so 1.50, 1.5 and 15e-1 compare equal. */
function significant(number: string): string {
  const parts = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([-+]?\d+))?$/.exec(number);
  if (!parts) return number;
  const fraction = parts[3] ?? '';
  const digits = (parts[2] + fraction).replace(/^0+/, '');
  const trimmed = digits.replace(/0+$/, '');
  if (trimmed === '') return '0';
  return `${parts[1]}${trimmed}e${Number(parts[4] ?? 0) - fraction.length + digits.length - trimmed.length}`;
}

/**
 * True when this JSON number may stay a number: JavaScript prints it back with the same
 * value and, for a number written out as a whole number, it is no larger than 2^53 - 1.
 */
function survives(number: string): boolean {
  // Up to 15 significant digits always survive; only an exponent can take them out of range.
  if (number.length <= 15 && !/e/i.test(number)) return true;
  // One rule for whole numbers, or a column of ids would switch type from row to row by chance.
  if (/^-?\d+$/.test(number)) return Number.isSafeInteger(Number(number));
  const printed = String(Number(number));
  return printed === number || significant(number) === significant(printed);
}

/**
 * JSON.parse, except that a number JavaScript cannot hold exactly, and any number written
 * out as a whole number beyond 2^53 - 1 in size, becomes a string of its original digits.
 * Every other value is what JSON.parse returns, and text that is not JSON throws as it
 * does there.
 */
export function parseJsonExact(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  // The text is valid JSON, so outside a string a digit or "-" always starts a number.
  let quoted = '';
  let copied = 0;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      i += 1;
      while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      i += 1;
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      NUMBER.lastIndex = i;
      const number = NUMBER.exec(text)![0];
      if (!survives(number)) {
        quoted += `${text.slice(copied, i)}"${number}"`;
        copied = i + number.length;
      }
      i += number.length;
    } else {
      i += 1;
    }
  }
  return copied === 0 ? parsed : JSON.parse(quoted + text.slice(copied));
}

/**
 * True when a tool argument holds a number that may already have been rounded: the
 * MCP SDK parses the request with JSON.parse, so the caller's digits are gone, and
 * an integer outside the safe range (or an overflow to Infinity) cannot be trusted.
 */
export function mayBeRounded(value: unknown): boolean {
  if (typeof value === 'number') {
    return !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value));
  }
  return typeof value === 'object' && value !== null && Object.values(value).some(mayBeRounded);
}
