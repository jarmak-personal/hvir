const UNSAFE_JS_CHARS: Readonly<Record<string, string>> = {
  '<': '\\u003C',
  '>': '\\u003E',
  '/': '\\u002F',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
}

/**
 * Serialize a JSON-compatible value into an inline JavaScript literal safe for
 * interpolation inside smoke evaluation scripts. Escapes HTML/JS breakout
 * characters (`<`, `>`, `/`, U+2028, and U+2029) while preserving exact
 * evaluated values.
 */
export function serializeSmokeJsValue(value: unknown): string {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) return 'undefined'
  return serialized.replace(/[<>/\u2028\u2029]/g, (char) => UNSAFE_JS_CHARS[char] ?? char)
}
