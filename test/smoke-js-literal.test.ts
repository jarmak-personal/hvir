import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { serializeSmokeJsValue } from '../src/main/smoke/smoke-js-literal'

describe('serializeSmokeJsValue', () => {
  it('escapes script breakout and line-separator characters while preserving exact evaluated values', () => {
    const payload = {
      closingTag: '</script><script>alert(1)</script>',
      slashes: 'a/b/c\\d"e\'f\n\r\t',
      separators: 'before\u2028middle\u2029after',
      nested: ['<tag>', true, 42, null],
      '</key>': 'value',
    }
    const literal = serializeSmokeJsValue(payload)
    expect(literal).not.toMatch(/[<>/\u2028\u2029]/)
    expect(JSON.parse(literal)).toEqual(payload)
    expect(runInNewContext(`(${literal})`)).toEqual(payload)
  })

  it('handles primitive and undefined values', () => {
    expect(serializeSmokeJsValue(undefined)).toBe('undefined')
    expect(runInNewContext(`(${serializeSmokeJsValue(undefined)})`)).toBeUndefined()
    expect(runInNewContext(`(${serializeSmokeJsValue(null)})`)).toBeNull()
    expect(runInNewContext(`(${serializeSmokeJsValue(true)})`)).toBe(true)
    expect(runInNewContext(`(${serializeSmokeJsValue(0)})`)).toBe(0)
    expect(runInNewContext(`(${serializeSmokeJsValue('plain')})`)).toBe('plain')
  })
})
