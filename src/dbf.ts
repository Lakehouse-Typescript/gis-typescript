import { GisError } from './model.js'
import type { Feature } from './model.js'
import { jsonInteger, mixedIntegerFields, wideIntegerText } from './integers.js'
const utf8 = new TextEncoder()
type Row = Record<string, unknown>
interface Field {
  name: string
  type: string
  width: number
  decimals: number
}

function encodingName(encoding: string): string {
  const label = encoding.trim().toLowerCase()
  if (label === '65001' || label === 'utf8') return 'utf-8'
  if (/^\d+$/.test(label)) return 'windows-' + label
  return label
}

/** Keep deleted rows as placeholders so indices continue to align with the SHP records. */
export function readDBF(bytes: Uint8Array, encoding?: string): (Row | null)[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length < 33) throw new GisError('truncated header', 'DBF')
  const count = view.getUint32(4, true),
    header = view.getUint16(8, true),
    stride = view.getUint16(10, true)
  if (header < 33 || header > bytes.length || stride < 1 || header + stride * count > bytes.length)
    throw new GisError('invalid table dimensions', 'DBF')
  const decoder = new TextDecoder(encodingName(encoding ?? (bytes[29] === 0x57 ? 'windows-1252' : 'utf-8')), {
    fatal: true,
    // Each field is part of a record, so a leading U+FEFF belongs to its value.
    ignoreBOM: true,
  })
  const fields: Field[] = []
  let length = 1,
    offset = 32
  for (; offset < header && bytes[offset] !== 13; offset += 32) {
    if (offset + 32 >= header) throw new GisError('truncated field descriptor', 'DBF')
    const name = decoder
      .decode(bytes.subarray(offset, offset + 11))
      .split('\0')[0]
      .trimEnd()
    const type = String.fromCharCode(bytes[offset + 11]),
      width = bytes[offset + 16],
      decimals = bytes[offset + 17]
    if (!name || !width || fields.some((f) => f.name === name))
      throw new GisError('invalid or duplicate field name or width', 'DBF')
    if (!['C', 'D', 'N', 'F', 'L'].includes(type))
      throw new GisError('unsupported field type ' + type, 'DBF.' + name)
    fields.push({ name, type, width, decimals })
    length += width
  }
  if (bytes[offset] !== 13 || length !== stride) throw new GisError('inconsistent record width', 'DBF')
  const result: (Row | null)[] = []
  for (let i = 0; i < count; i++) {
    let at = header + i * stride
    if (bytes[at] === 42) {
      result.push(null)
      continue
    }
    if (bytes[at++] !== 32) throw new GisError('invalid deletion marker', 'DBF row ' + i)
    const entries: [string, unknown][] = []
    for (const { name, type, width, decimals } of fields) {
      const text = decoder.decode(bytes.subarray(at, at + width)).replace(/[\0 ]+$/, '')
      at += width
      const value = text.trim()
      let field: unknown = text
      const path = 'DBF row ' + i + '.' + name
      if (type === 'L') {
        if (!/^[tfyn?]?$/i.test(value)) throw new GisError('invalid logical value', path)
        field = !value || value === '?' ? null : /^[ty]$/i.test(value)
      } else if (type === 'N' && decimals === 0 && /^[+-]?\d{16,}$/.test(value)) {
        field = jsonInteger(BigInt(value))
      } else if (type === 'N' || type === 'F') {
        field = !value || /^\*+$/.test(value) ? null : Number(value)
        if (field !== null && !Number.isFinite(field)) throw new GisError('invalid numeric value', path)
      } else if (type === 'D') {
        field = !value || value === '00000000' ? null : value.replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3')
      }
      entries.push([name, field])
    }
    result.push(Object.fromEntries(entries))
  }
  return result
}

function inferFields(features: readonly Feature[]): Field[] {
  const scratch = new Uint8Array(254)
  const mixed = mixedIntegerFields(features)
  const names = new Set<string>()
  for (const f of features) for (const key of Object.keys(f.properties ?? {})) names.add(key)
  const seen = new Set<string>()
  return [...names].map((name) => {
    const path = 'DBF.' + name
    if (!/^[A-Za-z_][A-Za-z_0-9]{0,9}$/.test(name) || seen.has(name.toUpperCase())) {
      throw new GisError('use unique case-insensitive ASCII identifiers of 1 to 10 characters', path)
    }
    seen.add(name.toUpperCase())
    let type = '',
      width = 1,
      decimals = 0,
      whole = 1
    for (const f of features) {
      const value = getField(f, name)
      if (value == null) continue
      if (mixed.has(name)) {
        if (!wideIntegerText(value) && !Number.isSafeInteger(value))
          throw new GisError('expected an exact integer in this field', path)
        type = 'N'
        whole = Math.max(whole, String(value).length)
        continue
      }
      const next =
        typeof value === 'string'
          ? 'C'
          : typeof value === 'boolean'
            ? 'L'
            : typeof value === 'number'
              ? 'N'
              : ''
      if (!next || (type && type !== next)) throw new GisError('expected one scalar type per field', path)
      type = next
      if (typeof value === 'string') {
        if (/[\0]| $/.test(value)) throw new GisError('text field ends with a space or contains NUL', path)
        const { read, written } = utf8.encodeInto(value, scratch)
        if (read !== value.length) throw new GisError('field exceeds DBF width', path)
        width = Math.max(width, written)
      }
      if (typeof value === 'number') {
        if (!Number.isFinite(value) || Math.abs(value) >= 1e20)
          throw new GisError('number exceeds DBF precision', path)
        const [integer, fraction = ''] = value.toFixed(15).split('.')
        whole = Math.max(whole, integer.length)
        let places = 0
        while (places < 15 && Number(value.toFixed(places)) !== value) places++
        if (Number(value.toFixed(places)) !== value) throw new GisError('number exceeds DBF precision', path)
        decimals = Math.max(decimals, Math.min(places, fraction.length))
      }
    }
    if (type === 'N') width = whole + (decimals ? decimals + 1 : 0)
    if (width > (type === 'N' ? 20 : 254)) throw new GisError('field exceeds DBF width', path)
    return { name, type: type || 'C', width, decimals }
  })
}
function getField(f: Feature, name: string) {
  return f.properties && Object.hasOwn(f.properties, name) ? f.properties[name] : null
}
export function writeDBF(features: readonly Feature[]): Uint8Array {
  const fields = inferFields(features)
  const header = 33 + 32 * fields.length
  const stride = fields.reduce((sum, f) => sum + f.width, 1)
  if (header > 65535 || stride > 65535) throw new GisError('schema exceeds dBASE limits', 'DBF')
  const bytes = new Uint8Array(header + features.length * stride + 1)
  const view = new DataView(bytes.buffer)
  const date = new Date()
  bytes.set([3, date.getUTCFullYear() - 1900, date.getUTCMonth() + 1, date.getUTCDate()])
  view.setUint32(4, features.length, true)
  view.setUint16(8, header, true)
  view.setUint16(10, stride, true)
  for (const [i, field] of fields.entries()) {
    const start = 32 + i * 32
    bytes.set(utf8.encode(field.name), start)
    bytes[start + 11] = field.type.charCodeAt(0)
    bytes[start + 16] = field.width
    bytes[start + 17] = field.decimals
  }
  bytes[header - 1] = 13
  bytes.fill(32, header)
  let offset = header
  for (const f of features) {
    offset++
    for (const { name, width, decimals, type } of fields) {
      const value = getField(f, name)
      if (value == null) {
        if (type === 'L') bytes[offset] = 63
        if (type === 'N') bytes.fill(42, offset, offset + width)
      } else {
        const text =
          typeof value === 'number' ? value.toFixed(decimals) :
          typeof value === 'boolean' ? (value ? 'T' : 'F') : String(value)
        // Numeric fields contain ASCII and are right-aligned in the space-filled record.
        const start = type === 'N' ? offset + width - text.length : offset
        if (start < offset || utf8.encodeInto(text, bytes.subarray(start, offset + width)).read !== text.length)
          throw new GisError('field value exceeds width', 'DBF.' + name)
      }
      offset += width
    }
  }
  bytes[offset] = 26
  return bytes
}
