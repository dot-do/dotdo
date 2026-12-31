/**
 * Unit tests for canonical Sqids ID codec, SCHEMA.md D2 variants,
 * DNS namespace alphabet, 53-bit / 63-bit bit-packing, and O(1) block keys.
 */

import { describe, it, expect } from 'vitest'
import {
  SQIDS_DEFAULT_ALPHABET,
  SQIDS_DNS_ALPHABET,
  MAX_TYPE_ID,
  MAX_SEQ,
  SEQ_STRIDE,
  MAX_TYPE_ID_BIGINT,
  MAX_SEQ_BIGINT,
  MAX_SQLITE_INT64,
  DEFAULT_BLOCK_SHIFT,
  SqidsCodec,
  defaultSqids,
  dnsSqids,
  encodeNamespaceDns,
  decodeNamespaceDns,
  formatNamespaceHost,
  encodeDocId,
  encodeAsOfId,
  encodeVersionId,
  encodeShareId,
  encodeBlockId,
  decodeId,
  packTypeSeq,
  unpackTypeSeq,
  packTypeSeqRange,
  packTypeSeqBigInt,
  unpackTypeSeqBigInt,
  packBlockKey,
  blockSlotIndex,
  unpackBlockKey,
} from '../storage/sqids-id'

describe('sqids-id', () => {
  describe('alphabets & SqidsCodec basics', () => {
    it('uses vowel-free 52-char default alphabet and 31-char lowercase DNS alphabet', () => {
      expect(SQIDS_DEFAULT_ALPHABET).toBe('bcdfghjklmnpqrstvwxyzBCDFGHJKLMNPQRSTVWXYZ0123456789')
      expect(SQIDS_DEFAULT_ALPHABET).toHaveLength(52)
      expect(/[aeiouAEIOU]/.test(SQIDS_DEFAULT_ALPHABET)).toBe(false)
      expect(new Set(SQIDS_DEFAULT_ALPHABET).size).toBe(52)

      expect(SQIDS_DNS_ALPHABET).toBe('bcdfghjklmnpqrstvwxyz0123456789')
      expect(SQIDS_DNS_ALPHABET).toHaveLength(31)
      expect(/[aeiouA-Z]/.test(SQIDS_DNS_ALPHABET)).toBe(false)
      expect(new Set(SQIDS_DNS_ALPHABET).size).toBe(31)
    })

    it('round-trips edge values, leading zeros, multi-element tuples & MAX_SAFE_INTEGER', () => {
      const cases: number[][] = [
        [0],
        [1],
        [0, 0],
        [0, 0, 1],
        [0, 1, 0, 2, 0],
        [1, 2, 3],
        [1, 42, 7, 12345],
        [999_999_999],
        [2 ** 31 - 1, 2 ** 32],
        [Number.MAX_SAFE_INTEGER],
        [1, Number.MAX_SAFE_INTEGER, 0, 42],
      ]

      for (const tuple of cases) {
        const encoded = defaultSqids.encode(tuple)
        expect(encoded.length).toBeGreaterThan(0)
        expect(/^[bcdfghjklmnpqrstvwxyzBCDFGHJKLMNPQRSTVWXYZ0123456789]+$/.test(encoded)).toBe(true)
        expect(defaultSqids.decode(encoded)).toEqual(tuple)
      }
    })

    it('handles BigInt 63-bit and 64-bit values losslessly', () => {
      const bigCases: bigint[][] = [
        [0n],
        [MAX_SQLITE_INT64],
        [1n, MAX_SQLITE_INT64, 0n],
        [(1n << 64n) - 1n],
        [123456789012345678901234567890n],
      ]

      for (const tuple of bigCases) {
        const encoded = defaultSqids.encodeBigInt(tuple)
        expect(defaultSqids.decodeBigInt(encoded)).toEqual(tuple)
      }

      // decode() throws cleanly when decoded value exceeds Number.MAX_SAFE_INTEGER
      const tooBig = defaultSqids.encodeBigInt([MAX_SQLITE_INT64])
      expect(() => defaultSqids.decode(tooBig)).toThrow(RangeError)
    })

    it('returns empty array on empty or invalid input', () => {
      expect(defaultSqids.encode([])).toBe('')
      expect(defaultSqids.decode('')).toEqual([])
      expect(defaultSqids.decode('contains-vowel-aeiou')).toEqual([])
      expect(defaultSqids.decode('bad!char')).toEqual([])
    })

    it('supports minLength padding and round-trips accurately', () => {
      for (const minLength of [0, 4, 8, 16, 32]) {
        const codec = new SqidsCodec({ minLength })
        for (const tuple of [[0], [1, 2], [1, 42, 7, 999]]) {
          const encoded = codec.encode(tuple)
          expect(encoded.length).toBeGreaterThanOrEqual(minLength)
          expect(codec.decode(encoded)).toEqual(tuple)
        }
      }
    })

    it('honors optional custom blocklist by incrementing offset', () => {
      const probe = new SqidsCodec()
      const raw = probe.encode([42])
      const padded = new SqidsCodec({ minLength: 5 })
      const blockedWord = padded.encode([42]).toLowerCase()
      const filtered = new SqidsCodec({ minLength: 5, blocklist: [blockedWord] })
      const alt = filtered.encode([42])
      expect(alt.toLowerCase()).not.toBe(blockedWord)
      expect(filtered.decode(alt)).toEqual([42])
      expect(raw.length).toBeGreaterThan(0)
    })

    it('validates constructor options & negative/non-integer inputs', () => {
      expect(() => new SqidsCodec({ alphabet: 'ab' })).toThrow()
      expect(() => new SqidsCodec({ alphabet: 'abcda' })).toThrow()
      expect(() => new SqidsCodec({ alphabet: 'abcé' })).toThrow()
      expect(() => new SqidsCodec({ minLength: -1 })).toThrow(RangeError)
      expect(() => new SqidsCodec({ minLength: 256 })).toThrow(RangeError)
      expect(() => defaultSqids.encode([-1])).toThrow(RangeError)
      expect(() => defaultSqids.encode([1.5])).toThrow(RangeError)
      expect(() => defaultSqids.encode([Number.MAX_SAFE_INTEGER + 1])).toThrow(RangeError)
    })

    it('matches official Sqids JS algorithm on reference ASCII alphabet', () => {
      // Standard Sqids default alphabet (official Sqids spec test vectors)
      const std = new SqidsCodec({
        alphabet: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
      })
      expect(std.encode([1, 2, 3])).toBe('86Rf07')
      expect(std.decode('86Rf07')).toEqual([1, 2, 3])
      expect(std.encode([0])).toBe('bM')
      expect(std.decode('bM')).toEqual([0])
      expect(std.encode([1])).toBe('Uk')
      expect(std.decode('Uk')).toEqual([1])
    })
  })

  describe('DNS namespace alphabet ({sqid(ns)}.io.sb)', () => {
    it('encodes strictly lowercase vowel-free DNS labels with minLength support', () => {
      for (const ns of [0, 1, 42, 1337, 987654321]) {
        const label = encodeNamespaceDns(ns)
        expect(/^[bcdfghjklmnpqrstvwxyz0123456789]+$/.test(label)).toBe(true)
        expect(decodeNamespaceDns(label)).toBe(ns)

        const min8 = encodeNamespaceDns(ns, 8)
        expect(min8.length).toBeGreaterThanOrEqual(8)
        expect(/^[bcdfghjklmnpqrstvwxyz0123456789]+$/.test(min8)).toBe(true)
        expect(decodeNamespaceDns(min8)).toBe(ns)

        const host = formatNamespaceHost(ns, 'io.sb', 6)
        expect(host.endsWith('.io.sb')).toBe(true)
        const hostLabel = host.slice(0, -'.io.sb'.length)
        expect(decodeNamespaceDns(hostLabel)).toBe(ns)
      }

      expect(decodeNamespaceDns('')).toBeNull()
      expect(decodeNamespaceDns('INVALID')).toBeNull()
      expect(decodeNamespaceDns(dnsSqids.encode([1, 2]))).toBeNull()
    })
  })

  describe('canonical SCHEMA.md D2 variants (1-5)', () => {
    it('round-trips all 5 canonical variants accurately', () => {
      const ts = 1_767_225_600_000
      const rand = 48_291_048_123_456

      const docId = encodeDocId(7, 12, 9001)
      expect(decodeId(docId)).toEqual({ variant: 1, kind: 'doc', ns: 7, type: 12, seq: 9001 })

      const asOfId = encodeAsOfId(7, 12, 9001, ts)
      expect(decodeId(asOfId)).toEqual({ variant: 2, kind: 'as-of', ns: 7, type: 12, seq: 9001, ts })

      const verId = encodeVersionId(7, 12, 9001, 3)
      expect(decodeId(verId)).toEqual({ variant: 3, kind: 'version', ns: 7, type: 12, seq: 9001, verSeq: 3 })

      const shareId = encodeShareId(7, 12, 9001, rand)
      expect(decodeId(shareId)).toEqual({ variant: 4, kind: 'share', ns: 7, type: 12, seq: 9001, rand })

      const blockId = encodeBlockId(7, 12, 42, 255)
      expect(decodeId(blockId)).toEqual({ variant: 5, kind: 'block', ns: 7, type: 12, blockId: 42, rowIdx: 255 })

      // Leading-zero fields
      expect(decodeId(encodeDocId(0, 0, 0))).toEqual({ variant: 1, kind: 'doc', ns: 0, type: 0, seq: 0 })
    })

    it('rejects unknown variants and malformed tuple lengths', () => {
      expect(decodeId('')).toBeNull()
      expect(decodeId('invalid-with-vowels')).toBeNull()
      expect(decodeId(defaultSqids.encode([9, 1, 2, 3]))).toBeNull()
      expect(decodeId(defaultSqids.encode([1, 1, 2]))).toBeNull()
      expect(decodeId(defaultSqids.encode([1, 1, 2, 3, 4]))).toBeNull()
      expect(decodeId(defaultSqids.encode([2, 1, 2, 3]))).toBeNull()
      expect(decodeId(defaultSqids.encode([5, 1, 2, 3]))).toBeNull()
    })
  })

  describe('bit-packed key helpers (53-bit number & 63-bit BigInt)', () => {
    it('packs and unpacks 53-bit (typeId, seq) across full boundary values', () => {
      expect(MAX_TYPE_ID).toBe(131_071)
      expect(SEQ_STRIDE).toBe(2 ** 36)
      expect(MAX_SEQ).toBe(2 ** 36 - 1)
      expect(packTypeSeq(MAX_TYPE_ID, MAX_SEQ)).toBe(Number.MAX_SAFE_INTEGER)

      const samples: Array<[number, number]> = [
        [0, 0],
        [0, 1],
        [0, MAX_SEQ],
        [1, 0],
        [42, 123_456_789],
        [1024, 2 ** 32 + 99],
        [MAX_TYPE_ID, 0],
        [MAX_TYPE_ID, MAX_SEQ],
      ]

      for (const [typeId, seq] of samples) {
        const pk = packTypeSeq(typeId, seq)
        expect(Number.isSafeInteger(pk)).toBe(true)
        expect(pk).toBe(typeId * SEQ_STRIDE + seq)
        expect(unpackTypeSeq(pk)).toEqual({ typeId, seq })
      }

      const range = packTypeSeqRange(42)
      expect(range.minPk).toBe(packTypeSeq(42, 0))
      expect(range.maxPk).toBe(packTypeSeq(42, MAX_SEQ))
      expect(range.minPk).toBeLessThan(range.maxPk)
    })

    it('validates 53-bit pack/unpack bounds', () => {
      expect(() => packTypeSeq(-1, 0)).toThrow(RangeError)
      expect(() => packTypeSeq(MAX_TYPE_ID + 1, 0)).toThrow(RangeError)
      expect(() => packTypeSeq(1, -1)).toThrow(RangeError)
      expect(() => packTypeSeq(1, MAX_SEQ + 1)).toThrow(RangeError)
      expect(() => packTypeSeq(1.2, 0)).toThrow(RangeError)
      expect(() => unpackTypeSeq(-1)).toThrow(RangeError)
      expect(() => unpackTypeSeq(Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError)
    })

    it('packs and unpacks 63-bit BigInt (typeId, seq) across full signed SQLite int64 range', () => {
      expect(packTypeSeqBigInt(MAX_TYPE_ID_BIGINT, MAX_SEQ_BIGINT)).toBe(MAX_SQLITE_INT64)

      const samples: Array<[number | bigint, number | bigint]> = [
        [0, 0],
        [0, MAX_SEQ_BIGINT],
        [1, 0],
        [777, (1n << 40n) + 12345n],
        [MAX_TYPE_ID_BIGINT, MAX_SEQ_BIGINT],
      ]

      for (const [typeId, seq] of samples) {
        const pk = packTypeSeqBigInt(typeId, seq)
        expect(pk >= 0n && pk <= MAX_SQLITE_INT64).toBe(true)
        expect(unpackTypeSeqBigInt(pk)).toEqual({ typeId: Number(typeId), seq: BigInt(seq) })
      }

      expect(() => packTypeSeqBigInt(-1n, 0n)).toThrow(RangeError)
      expect(() => packTypeSeqBigInt(MAX_TYPE_ID_BIGINT + 1n, 0n)).toThrow(RangeError)
      expect(() => packTypeSeqBigInt(0n, MAX_SEQ_BIGINT + 1n)).toThrow(RangeError)
      expect(() => unpackTypeSeqBigInt(-1n)).toThrow(RangeError)
      expect(() => unpackTypeSeqBigInt(MAX_SQLITE_INT64 + 1n)).toThrow(RangeError)
    })

    it('computes O(1) block keys and slot indices accurately', () => {
      expect(DEFAULT_BLOCK_SHIFT).toBe(8)
      expect(packBlockKey(5, 0)).toBe(packTypeSeq(5, 0))
      expect(packBlockKey(5, 255)).toBe(packTypeSeq(5, 0))
      expect(packBlockKey(5, 256)).toBe(packTypeSeq(5, 1))
      expect(packBlockKey(5, 513)).toBe(packTypeSeq(5, 2))
      expect(blockSlotIndex(0)).toBe(0)
      expect(blockSlotIndex(255)).toBe(255)
      expect(blockSlotIndex(256)).toBe(0)
      expect(blockSlotIndex(513)).toBe(1)

      expect(unpackBlockKey(packBlockKey(5, 513))).toEqual({
        typeId: 5,
        blockId: 2,
        startSeq: 512,
        endSeq: 767,
        blockSize: 256,
      })

      // Large >32-bit seq must not overflow bitwise shift
      const highSeq = 2 ** 34 + 7
      expect(packBlockKey(3, highSeq, 8)).toBe(packTypeSeq(3, Math.floor(highSeq / 256)))
      expect(blockSlotIndex(highSeq, 8)).toBe(7)

      // Custom blockShift
      expect(packBlockKey(9, 100, 6)).toBe(packTypeSeq(9, 1))
      expect(blockSlotIndex(100, 6)).toBe(36)
      expect(() => packBlockKey(1, 0, -1)).toThrow(RangeError)
      expect(() => packBlockKey(1, 0, 36)).toThrow(RangeError)
    })
  })
})
