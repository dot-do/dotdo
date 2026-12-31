/**
 * Canonical Sqids ID Codec & Bit-Packed SQLite Integer Key Helpers
 *
 * Implements SCHEMA.md D2 canonical Sqids base62-style IDs and 53-bit / 63-bit
 * integer primary key packing for Cloudflare Durable Object SQLite (`rowid`).
 *
 * - Zero external dependencies (pure TypeScript).
 * - Vowel-free 52-char default alphabet (matches `snippets/src/analytics-inject.ts`),
 *   preventing accidental English profanity without a giant blocklist.
 * - Vowel-free 31-char lowercase DNS alphabet for `{sqid(ns)}.io.sb` subdomains.
 * - Exact Sqids algorithm round-trip compatible with the Sqids specification
 *   (BigInt-backed internals so 53-bit JS numbers and 63/64-bit BigInts never lose precision).
 *
 * Canonical D2 Variants:
 * - `1`: doc                   `[1, ns, type, seq]`
 * - `2`: as-of                 `[2, ns, type, seq, ts]`
 * - `3`: exact version         `[3, ns, type, seq, verSeq]`
 * - `4`: unguessable share/tok `[4, ns, type, seq, rand]`
 * - `5`: direct block address  `[5, ns, type, blockId, rowIdx]`
 *
 * @module db/storage/sqids-id
 */

// ============================================================================
// Alphabets & Constants
// ============================================================================

/**
 * Vowel-free 52-char alphabet (21 lowercase consonants + 21 uppercase consonants + 10 digits).
 * Matches `snippets/src/analytics-inject.ts`.
 */
export const SQIDS_DEFAULT_ALPHABET = 'bcdfghjklmnpqrstvwxyzBCDFGHJKLMNPQRSTVWXYZ0123456789'

/**
 * Vowel-free 31-char lowercase DNS-safe alphabet for `{sqid(ns)}.io.sb` hostnames.
 */
export const SQIDS_DNS_ALPHABET = 'bcdfghjklmnpqrstvwxyz0123456789'

/** Default Sqids blocklist (empty; vowel-free alphabets omit English vowels by construction). */
export const DEFAULT_BLOCKLIST: ReadonlySet<string> = new Set()

// Bit-packing bounds for 53-bit JS safe integer (`Number.MAX_SAFE_INTEGER = 2**53 - 1`):
// 17 bits typeId (131,072 types) + 36 bits seq (68,719,476,736 rows/type) = 53 bits.
export const TYPE_ID_BITS = 17
export const SEQ_BITS = 36
export const MAX_TYPE_ID = 2 ** TYPE_ID_BITS - 1 // 131,071
export const SEQ_STRIDE = 2 ** SEQ_BITS // 68,719,476,736
export const MAX_SEQ = SEQ_STRIDE - 1 // 68,719,476,735
export const DEFAULT_BLOCK_SHIFT = 8 // 256 rows per block

// Bit-packing bounds for 63-bit signed SQLite INTEGER PRIMARY KEY (`2n**63n - 1n`):
// 17 bits typeId (131,072 types) + 46 bits seq (70,368,744,177,664 rows/type) = 63 bits.
export const BIGINT_TYPE_ID_BITS = 17n
export const BIGINT_SEQ_BITS = 46n
export const MAX_TYPE_ID_BIGINT = (1n << BIGINT_TYPE_ID_BITS) - 1n // 131,071n
export const MAX_SEQ_BIGINT = (1n << BIGINT_SEQ_BITS) - 1n // 70,368,744,177,663n
export const MAX_SQLITE_INT64 = (1n << 63n) - 1n

const MAX_MIN_LENGTH = 255
const MIN_ALPHABET_LENGTH = 3
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)

// ============================================================================
// Sqids Types & Implementation (Spec-Compatible)
// ============================================================================

export interface SqidsOptions {
  /** Custom alphabet (at least 3 unique ASCII characters). Defaults to vowel-free 52-char alphabet. */
  alphabet?: string
  /** Minimum generated ID length in [0, 255]. Defaults to 0. */
  minLength?: number
  /** Optional words to avoid generating. Defaults to empty set. */
  blocklist?: Iterable<string>
}

/**
 * Deterministic Sqids shuffle matching the official Sqids specification.
 */
function shuffle(alphabet: string): string {
  const chars = alphabet.split('')
  const len = chars.length
  for (let i = 0, j = len - 1; j > 0; i++, j--) {
    const r = (i * j + chars[i]!.charCodeAt(0) + chars[j]!.charCodeAt(0)) % len
    const tmp = chars[i]!
    chars[i] = chars[r]!
    chars[r] = tmp
  }
  return chars.join('')
}

function toIdBigInt(num: bigint, alphabet: string): string {
  const base = BigInt(alphabet.length)
  const chars: string[] = []
  let result = num
  do {
    chars.push(alphabet[Number(result % base)]!)
    result /= base
  } while (result > 0n)
  chars.reverse()
  return chars.join('')
}

function toBigInt(id: string, alphabet: string): bigint {
  const base = BigInt(alphabet.length)
  let acc = 0n
  for (let i = 0; i < id.length; i++) {
    const idx = alphabet.indexOf(id[i]!)
    if (idx === -1) return -1n
    acc = acc * base + BigInt(idx)
  }
  return acc
}

function validateNonNegativeSafeInt(value: number, name: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer, got ${value}`)
  }
}

function validateNonNegativeBigInt(value: number | bigint, name: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new RangeError(`${name} must be a non-negative bigint, got ${value}`)
    }
    return value
  }
  validateNonNegativeSafeInt(value, name)
  return BigInt(value)
}

/**
 * Zero-dependency Sqids encoder/decoder compatible with the official Sqids spec.
 */
export class SqidsCodec {
  readonly alphabet: string
  readonly minLength: number
  private readonly alphabetSet: Set<string>
  private readonly blocklist: Set<string>

  constructor(options: SqidsOptions = {}) {
    const rawAlphabet = options.alphabet ?? SQIDS_DEFAULT_ALPHABET
    if (rawAlphabet.length < MIN_ALPHABET_LENGTH) {
      throw new Error(`Alphabet length must be at least ${MIN_ALPHABET_LENGTH}`)
    }
    const chars = new Set<string>()
    for (let i = 0; i < rawAlphabet.length; i++) {
      const code = rawAlphabet.charCodeAt(i)
      if (code > 0x7f) {
        throw new Error('Alphabet cannot contain multibyte characters')
      }
      const ch = rawAlphabet[i]!
      if (chars.has(ch)) {
        throw new Error(`Alphabet must contain unique characters (duplicate: "${ch}")`)
      }
      chars.add(ch)
    }

    const minLength = options.minLength ?? 0
    if (!Number.isInteger(minLength) || minLength < 0 || minLength > MAX_MIN_LENGTH) {
      throw new RangeError(`minLength must be an integer between 0 and ${MAX_MIN_LENGTH}`)
    }

    this.alphabet = shuffle(rawAlphabet)
    this.alphabetSet = chars
    this.minLength = minLength

    const filteredBlocklist = new Set<string>()
    if (options.blocklist) {
      const lowerAlphabet = new Set(rawAlphabet.toLowerCase().split(''))
      for (const word of options.blocklist) {
        if (word.length < 3) continue
        const lowered = word.toLowerCase()
        let valid = true
        for (let i = 0; i < lowered.length; i++) {
          if (!lowerAlphabet.has(lowered[i]!)) {
            valid = false
            break
          }
        }
        if (valid) filteredBlocklist.add(lowered)
      }
    }
    this.blocklist = filteredBlocklist
  }

  /**
   * Encode an array of non-negative safe integers into a Sqids string.
   */
  encode(numbers: readonly number[]): string {
    if (numbers.length === 0) return ''
    const bigs = new Array<bigint>(numbers.length)
    for (let i = 0; i < numbers.length; i++) {
      const n = numbers[i]!
      validateNonNegativeSafeInt(n, `numbers[${i}]`)
      bigs[i] = BigInt(n)
    }
    return this.encodeBigIntInternal(bigs, 0)
  }

  /**
   * Encode an array of non-negative BigInts (or safe numbers) without precision loss.
   */
  encodeBigInt(numbers: readonly (number | bigint)[]): string {
    if (numbers.length === 0) return ''
    const bigs = new Array<bigint>(numbers.length)
    for (let i = 0; i < numbers.length; i++) {
      bigs[i] = validateNonNegativeBigInt(numbers[i]!, `numbers[${i}]`)
    }
    return this.encodeBigIntInternal(bigs, 0)
  }

  /**
   * Decode a Sqids string back into an array of non-negative safe integers.
   * Returns `[]` if the input is empty or contains invalid characters.
   * Throws RangeError if any decoded element exceeds `Number.MAX_SAFE_INTEGER`.
   */
  decode(id: string): number[] {
    const bigs = this.decodeBigInt(id)
    const out = new Array<number>(bigs.length)
    for (let i = 0; i < bigs.length; i++) {
      const v = bigs[i]!
      if (v > MAX_SAFE_BIGINT) {
        throw new RangeError(`Decoded value ${v} exceeds Number.MAX_SAFE_INTEGER; use decodeBigInt()`)
      }
      out[i] = Number(v)
    }
    return out
  }

  /**
   * Decode a Sqids string back into an array of non-negative BigInts.
   * Returns `[]` if the input is empty or contains characters outside the alphabet.
   */
  decodeBigInt(id: string): bigint[] {
    const ret: bigint[] = []
    if (id.length === 0) return ret

    for (let i = 0; i < id.length; i++) {
      if (!this.alphabetSet.has(id[i]!)) {
        return []
      }
    }

    const prefix = id[0]!
    const offset = this.alphabet.indexOf(prefix)
    let alphabet = this.alphabet.slice(offset) + this.alphabet.slice(0, offset)
    alphabet = alphabet.split('').reverse().join('')

    let remaining = id.slice(1)
    while (remaining.length > 0) {
      const separator = alphabet[0]!
      const chunks = remaining.split(separator)
      if (chunks.length > 0) {
        if (chunks[0] === '') {
          // Hit minLength padding separator — remaining bytes are padding.
          return ret
        }
        const value = toBigInt(chunks[0]!, alphabet.slice(1))
        if (value < 0n) return []
        ret.push(value)
        if (chunks.length > 1) {
          alphabet = shuffle(alphabet)
        }
      }
      remaining = chunks.slice(1).join(separator)
    }

    return ret
  }

  private encodeBigIntInternal(numbers: readonly bigint[], increment: number): string {
    if (increment > this.alphabet.length) {
      throw new Error('Reached max attempts to re-generate the ID')
    }

    const alphaLen = this.alphabet.length
    const alphaLenBig = BigInt(alphaLen)

    let offset = numbers.length
    for (let i = 0; i < numbers.length; i++) {
      const charIdx = Number(numbers[i]! % alphaLenBig)
      offset = (this.alphabet.charCodeAt(charIdx) + i + offset) % alphaLen
    }
    offset = (offset + increment) % alphaLen

    let alphabet = this.alphabet.slice(offset) + this.alphabet.slice(0, offset)
    const prefix = alphabet[0]!
    alphabet = alphabet.split('').reverse().join('')

    const parts: string[] = [prefix]
    for (let i = 0; i < numbers.length; i++) {
      parts.push(toIdBigInt(numbers[i]!, alphabet.slice(1)))
      if (i < numbers.length - 1) {
        parts.push(alphabet[0]!)
        alphabet = shuffle(alphabet)
      }
    }

    let id = parts.join('')

    if (this.minLength > id.length) {
      id += alphabet[0]!
      while (this.minLength - id.length > 0) {
        alphabet = shuffle(alphabet)
        id += alphabet.slice(0, Math.min(this.minLength - id.length, alphabet.length))
      }
    }

    if (this.isBlockedId(id)) {
      return this.encodeBigIntInternal(numbers, increment + 1)
    }

    return id
  }

  private isBlockedId(id: string): boolean {
    if (this.blocklist.size === 0) return false
    const lowered = id.toLowerCase()
    for (const word of this.blocklist) {
      if (word.length <= lowered.length) {
        if (lowered.length <= 3 || word.length <= 3) {
          if (lowered === word) return true
        } else if (/\d/.test(word)) {
          if (lowered.startsWith(word) || lowered.endsWith(word)) return true
        } else if (lowered.includes(word)) {
          return true
        }
      }
    }
    return false
  }
}

// ============================================================================
// Shared Default Codecs
// ============================================================================

export const defaultSqids = new SqidsCodec({
  alphabet: SQIDS_DEFAULT_ALPHABET,
  minLength: 0,
})

export const dnsSqids = new SqidsCodec({
  alphabet: SQIDS_DNS_ALPHABET,
  minLength: 0,
})

/**
 * Encode a namespace integer into a lowercase DNS-safe Sqids label for `{sqid(ns)}.io.sb`.
 */
export function encodeNamespaceDns(ns: number, minLength = 0): string {
  validateNonNegativeSafeInt(ns, 'ns')
  if (minLength === 0) return dnsSqids.encode([ns])
  return new SqidsCodec({ alphabet: SQIDS_DNS_ALPHABET, minLength }).encode([ns])
}

/**
 * Decode a lowercase DNS-safe Sqids namespace label back into its integer ID.
 * Returns `null` if invalid or not a single-element tuple.
 */
export function decodeNamespaceDns(label: string): number | null {
  if (!label) return null
  try {
    const nums = dnsSqids.decode(label)
    if (nums.length !== 1) return null
    return nums[0]!
  } catch {
    return null
  }
}

/**
 * Format a canonical namespace hostname `{sqid(ns)}.io.sb`.
 */
export function formatNamespaceHost(ns: number, domain = 'io.sb', minLength = 0): string {
  return `${encodeNamespaceDns(ns, minLength)}.${domain}`
}

// ============================================================================
// Canonical SCHEMA.md D2 ID Variants
// ============================================================================

export type CanonicalIdVariant = 1 | 2 | 3 | 4 | 5

export interface DocId {
  variant: 1
  kind: 'doc'
  ns: number
  type: number
  seq: number
}

export interface AsOfId {
  variant: 2
  kind: 'as-of'
  ns: number
  type: number
  seq: number
  ts: number
}

export interface VersionId {
  variant: 3
  kind: 'version'
  ns: number
  type: number
  seq: number
  verSeq: number
}

export interface ShareId {
  variant: 4
  kind: 'share'
  ns: number
  type: number
  seq: number
  rand: number
}

export interface BlockAddressId {
  variant: 5
  kind: 'block'
  ns: number
  type: number
  blockId: number
  rowIdx: number
}

export type DecodedCanonicalId = DocId | AsOfId | VersionId | ShareId | BlockAddressId

/**
 * Variant 1 — canonical document ID: `[1, ns, type, seq]`.
 */
export function encodeDocId(
  ns: number,
  type: number,
  seq: number,
  codec: SqidsCodec = defaultSqids
): string {
  return codec.encode([1, ns, type, seq])
}

/**
 * Variant 2 — point-in-time as-of ID: `[2, ns, type, seq, ts]`.
 */
export function encodeAsOfId(
  ns: number,
  type: number,
  seq: number,
  ts: number,
  codec: SqidsCodec = defaultSqids
): string {
  return codec.encode([2, ns, type, seq, ts])
}

/**
 * Variant 3 — exact version ID: `[3, ns, type, seq, verSeq]`.
 */
export function encodeVersionId(
  ns: number,
  type: number,
  seq: number,
  verSeq: number,
  codec: SqidsCodec = defaultSqids
): string {
  return codec.encode([3, ns, type, seq, verSeq])
}

/**
 * Variant 4 — unguessable share/token ID: `[4, ns, type, seq, rand]`.
 */
export function encodeShareId(
  ns: number,
  type: number,
  seq: number,
  rand: number,
  codec: SqidsCodec = defaultSqids
): string {
  return codec.encode([4, ns, type, seq, rand])
}

/**
 * Variant 5 — direct packed/columnar block address ID: `[5, ns, type, blockId, rowIdx]`.
 */
export function encodeBlockId(
  ns: number,
  type: number,
  blockId: number,
  rowIdx: number,
  codec: SqidsCodec = defaultSqids
): string {
  return codec.encode([5, ns, type, blockId, rowIdx])
}

/**
 * Decode any canonical SCHEMA.md D2 Sqids ID (variants 1-5).
 * Returns `null` if the string is invalid or does not match a known variant tuple.
 */
export function decodeId(
  id: string,
  codec: SqidsCodec = defaultSqids
): DecodedCanonicalId | null {
  if (!id) return null
  let nums: number[]
  try {
    nums = codec.decode(id)
  } catch {
    return null
  }
  if (nums.length < 4) return null

  const variant = nums[0]!
  switch (variant) {
    case 1:
      if (nums.length !== 4) return null
      return {
        variant: 1,
        kind: 'doc',
        ns: nums[1]!,
        type: nums[2]!,
        seq: nums[3]!,
      }
    case 2:
      if (nums.length !== 5) return null
      return {
        variant: 2,
        kind: 'as-of',
        ns: nums[1]!,
        type: nums[2]!,
        seq: nums[3]!,
        ts: nums[4]!,
      }
    case 3:
      if (nums.length !== 5) return null
      return {
        variant: 3,
        kind: 'version',
        ns: nums[1]!,
        type: nums[2]!,
        seq: nums[3]!,
        verSeq: nums[4]!,
      }
    case 4:
      if (nums.length !== 5) return null
      return {
        variant: 4,
        kind: 'share',
        ns: nums[1]!,
        type: nums[2]!,
        seq: nums[3]!,
        rand: nums[4]!,
      }
    case 5:
      if (nums.length !== 5) return null
      return {
        variant: 5,
        kind: 'block',
        ns: nums[1]!,
        type: nums[2]!,
        blockId: nums[3]!,
        rowIdx: nums[4]!,
      }
    default:
      return null
  }
}

// ============================================================================
// Bit-Packed SQLite Integer Key Helpers (53-bit Number & 63-bit BigInt)
// ============================================================================

/**
 * Pack `(typeId, seq)` into a 53-bit JS safe integer: `typeId * 2**36 + seq`.
 * Supports 131,072 types (`0..131071`) x 68.7B rows/type (`0..68719476735`).
 */
export function packTypeSeq(typeId: number, seq: number): number {
  validateNonNegativeSafeInt(typeId, 'typeId')
  validateNonNegativeSafeInt(seq, 'seq')
  if (typeId > MAX_TYPE_ID) {
    throw new RangeError(`typeId out of range [0, ${MAX_TYPE_ID}]: ${typeId}`)
  }
  if (seq > MAX_SEQ) {
    throw new RangeError(`seq out of range [0, ${MAX_SEQ}]: ${seq}`)
  }
  return typeId * SEQ_STRIDE + seq
}

/**
 * Unpack a 53-bit JS safe integer key produced by `packTypeSeq()`.
 */
export function unpackTypeSeq(pk: number): { typeId: number; seq: number } {
  validateNonNegativeSafeInt(pk, 'pk')
  const typeId = Math.floor(pk / SEQ_STRIDE)
  const seq = pk - typeId * SEQ_STRIDE
  if (typeId > MAX_TYPE_ID) {
    throw new RangeError(`Packed key exceeds 53-bit typeId range: ${pk}`)
  }
  return { typeId, seq }
}

/**
 * Return the inclusive `[minPk, maxPk]` rowid range containing all rows for `typeId`.
 */
export function packTypeSeqRange(typeId: number): { minPk: number; maxPk: number } {
  return {
    minPk: packTypeSeq(typeId, 0),
    maxPk: packTypeSeq(typeId, MAX_SEQ),
  }
}

/**
 * Pack `(typeId, seq)` into a non-negative 63-bit SQLite signed INTEGER (`bigint`):
 * `(BigInt(typeId) << 46n) | BigInt(seq)`.
 * Supports 131,072 types (`0..131071`) x 70.3T rows/type (`0..70368744177663`).
 */
export function packTypeSeqBigInt(typeId: number | bigint, seq: number | bigint): bigint {
  const t = validateNonNegativeBigInt(typeId, 'typeId')
  const s = validateNonNegativeBigInt(seq, 'seq')
  if (t > MAX_TYPE_ID_BIGINT) {
    throw new RangeError(`typeId out of range [0, ${MAX_TYPE_ID_BIGINT}]: ${t}`)
  }
  if (s > MAX_SEQ_BIGINT) {
    throw new RangeError(`seq out of range [0, ${MAX_SEQ_BIGINT}]: ${s}`)
  }
  return (t << BIGINT_SEQ_BITS) | s
}

/**
 * Unpack a 63-bit signed SQLite INTEGER key produced by `packTypeSeqBigInt()`.
 */
export function unpackTypeSeqBigInt(pk: bigint): { typeId: number; seq: bigint } {
  if (typeof pk !== 'bigint' || pk < 0n || pk > MAX_SQLITE_INT64) {
    throw new RangeError(`pk must be a bigint in [0, ${MAX_SQLITE_INT64}], got ${pk}`)
  }
  const typeId = pk >> BIGINT_SEQ_BITS
  const seq = pk & MAX_SEQ_BIGINT
  if (typeId > MAX_TYPE_ID_BIGINT) {
    throw new RangeError(`Packed bigint key exceeds typeId range: ${pk}`)
  }
  return { typeId: Number(typeId), seq }
}

function validateBlockShift(blockShift: number): number {
  if (!Number.isInteger(blockShift) || blockShift < 0 || blockShift >= SEQ_BITS) {
    throw new RangeError(`blockShift must be an integer in [0, ${SEQ_BITS - 1}], got ${blockShift}`)
  }
  return 2 ** blockShift
}

/**
 * Compute the O(1) packed/columnar block `INTEGER PRIMARY KEY` for `(typeId, seq)`.
 * Zero directory lookup rows required: `blockId = floor(seq / 2**blockShift)`.
 */
export function packBlockKey(
  typeId: number,
  seq: number,
  blockShift = DEFAULT_BLOCK_SHIFT
): number {
  validateNonNegativeSafeInt(seq, 'seq')
  if (seq > MAX_SEQ) {
    throw new RangeError(`seq out of range [0, ${MAX_SEQ}]: ${seq}`)
  }
  const blockSize = validateBlockShift(blockShift)
  const blockId = Math.floor(seq / blockSize)
  return packTypeSeq(typeId, blockId)
}

/**
 * Compute the 0-based row offset within a block for `seq`.
 */
export function blockSlotIndex(seq: number, blockShift = DEFAULT_BLOCK_SHIFT): number {
  validateNonNegativeSafeInt(seq, 'seq')
  const blockSize = validateBlockShift(blockShift)
  return seq % blockSize
}

/**
 * Unpack a block `INTEGER PRIMARY KEY` produced by `packBlockKey()`.
 */
export function unpackBlockKey(
  blockPk: number,
  blockShift = DEFAULT_BLOCK_SHIFT
): { typeId: number; blockId: number; startSeq: number; endSeq: number; blockSize: number } {
  const blockSize = validateBlockShift(blockShift)
  const { typeId, seq: blockId } = unpackTypeSeq(blockPk)
  const startSeq = blockId * blockSize
  return {
    typeId,
    blockId,
    startSeq,
    endSeq: Math.min(MAX_SEQ, startSeq + blockSize - 1),
    blockSize,
  }
}
