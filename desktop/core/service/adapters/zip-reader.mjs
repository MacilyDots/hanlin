/**
 * Pure-JS ZIP reader and writer using built-in node:zlib (0 3rd-party deps).
 * Supports:
 * - Central Directory + EOCD (including comments up to 65535 bytes)
 * - UTF-8 filename flag (General Purpose Bit Flag bit 11, 0x0800) + CP437 fallback
 * - Data Descriptor (General Purpose Bit Flag bit 3, 0x0008)
 * - ZIP64 EOCD Locator, ZIP64 EOCD Record, and ZIP64 Extended Information Extra Field (0x0001)
 * - STORED (0) and DEFLATED (8) methods + CRC-32 verification via node:zlib.crc32
 */

import fs from 'node:fs'
import zlib from 'node:zlib'

const SIG_LOCAL_FILE = 0x04034b50
const SIG_DATA_DESCRIPTOR = 0x08074b50
const SIG_CENTRAL_DIR = 0x02014b50
const SIG_EOCD = 0x06054b50
const SIG_ZIP64_EOCD = 0x06064b50
const SIG_ZIP64_LOCATOR = 0x07064b50

const FLAG_ENCRYPTED = 0x0001
const FLAG_DATA_DESCRIPTOR = 0x0008
const FLAG_UTF8 = 0x0800

const METHOD_STORED = 0
const METHOD_DEFLATED = 8

// CP437 high-byte (0x80..0xFF) lookup table for legacy non-UTF-8 ZIP member names.
const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»' +
  '░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀' +
  'αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0'

function decodeCp437(buf) {
  let out = ''
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i]
    out += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80]
  }
  return out
}

function decodeZipFilename(buf, flagBits) {
  if (flagBits & FLAG_UTF8) {
    return buf.toString('utf8')
  }
  return decodeCp437(buf)
}

export class BadZipError extends Error {
  constructor(message) {
    super(message)
    this.name = 'BadZipError'
  }
}

function toSafeNumber(big, label) {
  if (big < 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BadZipError(`ZIP64 ${label} exceeds safe integer range`)
  }
  return Number(big)
}

function findEocd(buf) {
  if (buf.length < 22) {
    throw new BadZipError('ZIP file too short')
  }
  const minOffset = Math.max(0, buf.length - 22 - 65535)
  for (let offset = buf.length - 22; offset >= minOffset; offset -= 1) {
    if (buf.readUInt32LE(offset) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(offset + 20)
      if (offset + 22 + commentLen === buf.length) {
        return offset
      }
    }
  }
  throw new BadZipError('End of Central Directory record not found')
}

function parseZip64Extra(extraBuf, { needUncompressed, needCompressed, needLocalOffset, needDiskStart }) {
  let pos = 0
  while (pos + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(pos)
    const dataSize = extraBuf.readUInt16LE(pos + 2)
    pos += 4
    if (pos + dataSize > extraBuf.length) break
    if (headerId === 0x0001) {
      let fieldPos = pos
      const end = pos + dataSize
      const out = {}
      if (needUncompressed) {
        if (fieldPos + 8 > end) throw new BadZipError('Truncated ZIP64 uncompressed size')
        out.uncompressedSize = toSafeNumber(extraBuf.readBigUInt64LE(fieldPos), 'uncompressedSize')
        fieldPos += 8
      }
      if (needCompressed) {
        if (fieldPos + 8 > end) throw new BadZipError('Truncated ZIP64 compressed size')
        out.compressedSize = toSafeNumber(extraBuf.readBigUInt64LE(fieldPos), 'compressedSize')
        fieldPos += 8
      }
      if (needLocalOffset) {
        if (fieldPos + 8 > end) throw new BadZipError('Truncated ZIP64 localHeaderOffset')
        out.localHeaderOffset = toSafeNumber(extraBuf.readBigUInt64LE(fieldPos), 'localHeaderOffset')
        fieldPos += 8
      }
      if (needDiskStart) {
        if (fieldPos + 4 > end) throw new BadZipError('Truncated ZIP64 diskStart')
        out.diskStart = extraBuf.readUInt32LE(fieldPos)
      }
      return out
    }
    pos += dataSize
  }
  throw new BadZipError('Missing ZIP64 extended information extra field')
}

export class ZipArchive {
  constructor(buffer) {
    if (!Buffer.isBuffer(buffer)) {
      throw new BadZipError('Expected a Buffer')
    }
    this._buf = buffer
    this._entries = []
    this._byName = new Map()
    this._parse()
  }

  _parse() {
    const buf = this._buf
    const eocdOffset = findEocd(buf)
    let totalEntries = buf.readUInt16LE(eocdOffset + 10)
    let cdSize = buf.readUInt32LE(eocdOffset + 12)
    let cdOffset = buf.readUInt32LE(eocdOffset + 16)

    // Check for ZIP64 EOCD Locator immediately preceding EOCD
    if (
      eocdOffset >= 20
      && buf.readUInt32LE(eocdOffset - 20) === SIG_ZIP64_LOCATOR
    ) {
      const zip64EocdOffset = toSafeNumber(buf.readBigUInt64LE(eocdOffset - 12), 'zip64EocdOffset')
      if (zip64EocdOffset + 56 > buf.length || buf.readUInt32LE(zip64EocdOffset) !== SIG_ZIP64_EOCD) {
        throw new BadZipError('Invalid ZIP64 EOCD record')
      }
      const z64Entries = toSafeNumber(buf.readBigUInt64LE(zip64EocdOffset + 32), 'totalEntries')
      const z64CdSize = toSafeNumber(buf.readBigUInt64LE(zip64EocdOffset + 40), 'cdSize')
      const z64CdOffset = toSafeNumber(buf.readBigUInt64LE(zip64EocdOffset + 48), 'cdOffset')
      if (totalEntries === 0xffff) totalEntries = z64Entries
      if (cdSize === 0xffffffff) cdSize = z64CdSize
      if (cdOffset === 0xffffffff) cdOffset = z64CdOffset
    }

    if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > buf.length) {
      throw new BadZipError('Central Directory bounds exceed file size')
    }

    let pos = cdOffset
    const cdEnd = cdOffset + cdSize
    for (let i = 0; i < totalEntries; i += 1) {
      if (pos + 46 > cdEnd || buf.readUInt32LE(pos) !== SIG_CENTRAL_DIR) {
        throw new BadZipError('Corrupt Central Directory entry')
      }
      const flagBits = buf.readUInt16LE(pos + 8)
      const compressionMethod = buf.readUInt16LE(pos + 10)
      const crc32 = buf.readUInt32LE(pos + 16)
      let compressedSize = buf.readUInt32LE(pos + 20)
      let uncompressedSize = buf.readUInt32LE(pos + 24)
      const nameLen = buf.readUInt16LE(pos + 28)
      const extraLen = buf.readUInt16LE(pos + 30)
      const commentLen = buf.readUInt16LE(pos + 32)
      let diskStart = buf.readUInt16LE(pos + 34)
      let localHeaderOffset = buf.readUInt32LE(pos + 42)

      const nameStart = pos + 46
      const extraStart = nameStart + nameLen
      const nextPos = extraStart + extraLen + commentLen
      if (nextPos > cdEnd) {
        throw new BadZipError('Truncated Central Directory entry')
      }

      const filename = decodeZipFilename(buf.subarray(nameStart, extraStart), flagBits)
      const extraBuf = buf.subarray(extraStart, extraStart + extraLen)

      const needUncompressed = uncompressedSize === 0xffffffff
      const needCompressed = compressedSize === 0xffffffff
      const needLocalOffset = localHeaderOffset === 0xffffffff
      const needDiskStart = diskStart === 0xffff
      if (needUncompressed || needCompressed || needLocalOffset || needDiskStart) {
        const z64 = parseZip64Extra(extraBuf, {
          needUncompressed,
          needCompressed,
          needLocalOffset,
          needDiskStart,
        })
        if (needUncompressed) uncompressedSize = z64.uncompressedSize
        if (needCompressed) compressedSize = z64.compressedSize
        if (needLocalOffset) localHeaderOffset = z64.localHeaderOffset
        if (needDiskStart) diskStart = z64.diskStart
      }

      const entry = {
        filename,
        flagBits,
        isEncrypted: Boolean(flagBits & FLAG_ENCRYPTED),
        hasDataDescriptor: Boolean(flagBits & FLAG_DATA_DESCRIPTOR),
        isUtf8: Boolean(flagBits & FLAG_UTF8),
        isDir: filename.endsWith('/'),
        compressionMethod,
        crc32,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
        diskStart,
      }
      this._entries.push(entry)
      this._byName.set(filename, entry)
      pos = nextPos
    }
  }

  entries() {
    return this._entries
  }

  names() {
    return this._entries.map((e) => e.filename)
  }

  getEntry(name) {
    return this._byName.get(name) ?? null
  }

  readEntry(entryOrName) {
    const entry = typeof entryOrName === 'string' ? this.getEntry(entryOrName) : entryOrName
    if (!entry) {
      throw new BadZipError(`ZIP member not found: ${String(entryOrName)}`)
    }
    if (entry.isEncrypted) {
      throw new BadZipError(`ZIP member is encrypted: ${entry.filename}`)
    }
    const buf = this._buf
    const lhOffset = entry.localHeaderOffset
    if (lhOffset + 30 > buf.length || buf.readUInt32LE(lhOffset) !== SIG_LOCAL_FILE) {
      throw new BadZipError(`Invalid Local File Header for ${entry.filename}`)
    }
    const localNameLen = buf.readUInt16LE(lhOffset + 26)
    const localExtraLen = buf.readUInt16LE(lhOffset + 28)
    const dataStart = lhOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + entry.compressedSize
    if (dataEnd > buf.length) {
      throw new BadZipError(`Compressed payload out of bounds for ${entry.filename}`)
    }
    const rawSlice = buf.subarray(dataStart, dataEnd)
    let output
    if (entry.compressionMethod === METHOD_STORED) {
      output = Buffer.from(rawSlice)
    } else if (entry.compressionMethod === METHOD_DEFLATED) {
      try {
        output = zlib.inflateRawSync(rawSlice)
      } catch (err) {
        throw new BadZipError(`Deflate decompression failed for ${entry.filename}: ${err.message}`)
      }
    } else {
      throw new BadZipError(`Unsupported ZIP compression method ${entry.compressionMethod}`)
    }
    if (output.length !== entry.uncompressedSize) {
      throw new BadZipError(`Uncompressed size mismatch for ${entry.filename}`)
    }
    const actualCrc = zlib.crc32(output) >>> 0
    if (actualCrc !== (entry.crc32 >>> 0)) {
      throw new BadZipError(`CRC-32 mismatch for ${entry.filename}`)
    }
    return output
  }
}

export function readZipFile(filePath) {
  return new ZipArchive(fs.readFileSync(filePath))
}

/**
 * Pure-JS ZIP writer supporting UTF-8 bit 11, optional Data Descriptor (bit 3),
 * and optional forced ZIP64 headers (useful for backup + shadow tests).
 */
export function createZipBuffer(entries, {
  compress = true,
  useDataDescriptor = false,
  forceZip64 = false,
} = {}) {
  const localParts = []
  const cdParts = []
  let offset = 0

  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, 'utf8')
    const rawData = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data, 'utf8')
    const crc = zlib.crc32(rawData) >>> 0
    const useDeflate = item.compress ?? compress
    const method = useDeflate ? METHOD_DEFLATED : METHOD_STORED
    const compressed = useDeflate ? zlib.deflateRawSync(rawData, { level: 3 }) : rawData
    const wantDesc = item.useDataDescriptor ?? useDataDescriptor
    const wantZip64 = item.forceZip64 ?? forceZip64

    let flags = FLAG_UTF8
    if (wantDesc) flags |= FLAG_DATA_DESCRIPTOR

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(SIG_LOCAL_FILE, 0)
    localHeader.writeUInt16LE(wantZip64 ? 45 : 20, 4)
    localHeader.writeUInt16LE(flags, 6)
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0, 12)
    localHeader.writeUInt32LE(wantDesc ? 0 : crc, 14)
    localHeader.writeUInt32LE(wantDesc ? 0 : (wantZip64 ? 0xffffffff : compressed.length), 18)
    localHeader.writeUInt32LE(wantDesc ? 0 : (wantZip64 ? 0xffffffff : rawData.length), 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)

    let localExtra = Buffer.alloc(0)
    if (wantZip64 && !wantDesc) {
      localExtra = Buffer.alloc(20)
      localExtra.writeUInt16LE(0x0001, 0)
      localExtra.writeUInt16LE(16, 2)
      localExtra.writeBigUInt64LE(BigInt(rawData.length), 4)
      localExtra.writeBigUInt64LE(BigInt(compressed.length), 12)
    }
    localHeader.writeUInt16LE(localExtra.length, 28)

    const localOffset = offset
    localParts.push(localHeader, nameBuf, localExtra, compressed)
    offset += localHeader.length + nameBuf.length + localExtra.length + compressed.length

    if (wantDesc) {
      if (wantZip64) {
        const desc = Buffer.alloc(24)
        desc.writeUInt32LE(SIG_DATA_DESCRIPTOR, 0)
        desc.writeUInt32LE(crc, 4)
        desc.writeBigUInt64LE(BigInt(compressed.length), 8)
        desc.writeBigUInt64LE(BigInt(rawData.length), 16)
        localParts.push(desc)
        offset += desc.length
      } else {
        const desc = Buffer.alloc(16)
        desc.writeUInt32LE(SIG_DATA_DESCRIPTOR, 0)
        desc.writeUInt32LE(crc, 4)
        desc.writeUInt32LE(compressed.length, 8)
        desc.writeUInt32LE(rawData.length, 12)
        localParts.push(desc)
        offset += desc.length
      }
    }

    let cdExtra = Buffer.alloc(0)
    if (wantZip64) {
      cdExtra = Buffer.alloc(28)
      cdExtra.writeUInt16LE(0x0001, 0)
      cdExtra.writeUInt16LE(24, 2)
      cdExtra.writeBigUInt64LE(BigInt(rawData.length), 4)
      cdExtra.writeBigUInt64LE(BigInt(compressed.length), 12)
      cdExtra.writeBigUInt64LE(BigInt(localOffset), 20)
    }

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(SIG_CENTRAL_DIR, 0)
    cd.writeUInt16LE(wantZip64 ? 45 : 20, 4)
    cd.writeUInt16LE(wantZip64 ? 45 : 20, 6)
    cd.writeUInt16LE(flags, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(wantZip64 ? 0xffffffff : compressed.length, 20)
    cd.writeUInt32LE(wantZip64 ? 0xffffffff : rawData.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(cdExtra.length, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(wantZip64 ? 0xffffffff : localOffset, 42)

    cdParts.push(cd, nameBuf, cdExtra)
  }

  const cdBuf = Buffer.concat(cdParts)
  const cdOffset = offset
  const tailParts = [cdBuf]

  if (forceZip64) {
    const z64EocdOffset = cdOffset + cdBuf.length
    const z64Eocd = Buffer.alloc(56)
    z64Eocd.writeUInt32LE(SIG_ZIP64_EOCD, 0)
    z64Eocd.writeBigUInt64LE(44n, 4)
    z64Eocd.writeUInt16LE(45, 12)
    z64Eocd.writeUInt16LE(45, 14)
    z64Eocd.writeUInt32LE(0, 16)
    z64Eocd.writeUInt32LE(0, 20)
    z64Eocd.writeBigUInt64LE(BigInt(entries.length), 24)
    z64Eocd.writeBigUInt64LE(BigInt(entries.length), 32)
    z64Eocd.writeBigUInt64LE(BigInt(cdBuf.length), 40)
    z64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48)

    const z64Loc = Buffer.alloc(20)
    z64Loc.writeUInt32LE(SIG_ZIP64_LOCATOR, 0)
    z64Loc.writeUInt32LE(0, 4)
    z64Loc.writeBigUInt64LE(BigInt(z64EocdOffset), 8)
    z64Loc.writeUInt32LE(1, 16)

    tailParts.push(z64Eocd, z64Loc)
  }

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(SIG_EOCD, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(forceZip64 ? 0xffff : entries.length, 8)
  eocd.writeUInt16LE(forceZip64 ? 0xffff : entries.length, 10)
  eocd.writeUInt32LE(forceZip64 ? 0xffffffff : cdBuf.length, 12)
  eocd.writeUInt32LE(forceZip64 ? 0xffffffff : cdOffset, 16)
  eocd.writeUInt16LE(0, 20)
  tailParts.push(eocd)

  return Buffer.concat([...localParts, ...tailParts])
}
