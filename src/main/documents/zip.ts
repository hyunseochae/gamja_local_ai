/**
 * ZIP 읽기 — hwpx · docx · xlsx · pptx 는 모두 XML 파일을 ZIP 으로 묶은 것이다.
 *
 * 필요한 것만 한다: 목록(중앙 디렉터리)을 읽고, 이름으로 파일 하나를 꺼낸다 (저장 · deflate).
 * 남이 만든 파일을 여는 곳이라 믿지 않는다:
 *  - 풀린 크기는 목록에 적힌 숫자가 아니라 실제로 푼 양으로 막는다 (작은 파일이 수 GB 로 풀리는 "zip 폭탄").
 *  - 목록의 항목 수 · 위치는 모두 범위를 확인한다.
 *  - 파일을 디스크에 풀지 않는다 (이름에 ../ 가 들어 있어도 쓸 일이 없다).
 */
import zlib from 'node:zlib'

const END_SIGNATURE = 0x06054b50
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50
const ZIP64_END_SIGNATURE = 0x06064b50
const ENTRY_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
/** 목록에서 읽는 항목 수의 상한 (문서 파일은 많아야 수천 개다) */
const ENTRY_LIMIT = 50_000

export class ZipError extends Error {}

interface ZipEntry {
  name: string
  method: number
  compressedSize: number
  size: number
  offset: number
  encrypted: boolean
}

const u64 = (buffer: Buffer, offset: number): number => {
  const value = buffer.readBigUInt64LE(offset)
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipError('ZIP 목록의 숫자가 너무 큽니다')
  return Number(value)
}

export class Zip {
  private readonly entries = new Map<string, ZipEntry>()

  private constructor(private readonly buffer: Buffer) {}

  static open(buffer: Buffer): Zip {
    const zip = new Zip(buffer)
    zip.readDirectory()
    return zip
  }

  /** 들어 있는 파일 이름 (적힌 그대로) */
  names(): string[] {
    return [...this.entries.values()].map((entry) => entry.name)
  }

  has(name: string): boolean {
    return this.entries.has(name.toLowerCase())
  }

  /**
   * 파일 하나를 꺼낸다. 없으면 null.
   * @param limit 풀린 크기가 이보다 크면 오류 (실제로 푼 양으로 잰다)
   */
  read(name: string, limit: number): Buffer | null {
    const entry = this.entries.get(name.toLowerCase())
    if (!entry) return null
    if (entry.encrypted) throw new ZipError('암호가 걸린 ZIP 항목입니다')
    const buffer = this.buffer
    if (entry.offset + 30 > buffer.length || buffer.readUInt32LE(entry.offset) !== LOCAL_SIGNATURE) throw new ZipError('ZIP 항목의 자리가 잘못되었습니다')
    const start = entry.offset + 30 + buffer.readUInt16LE(entry.offset + 26) + buffer.readUInt16LE(entry.offset + 28)
    const end = start + entry.compressedSize
    if (end > buffer.length) throw new ZipError('ZIP 항목이 파일 끝을 넘어갑니다')
    const data = buffer.subarray(start, end)
    if (entry.method === 0) {
      if (data.length > limit) throw new ZipError('ZIP 항목이 너무 큽니다')
      return data
    }
    if (entry.method !== 8) throw new ZipError(`지원하지 않는 압축 방식입니다 (${entry.method})`)
    try {
      return zlib.inflateRawSync(data, { maxOutputLength: limit })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      throw new ZipError(code === 'ERR_BUFFER_TOO_LARGE' ? 'ZIP 항목을 풀면 너무 큽니다' : 'ZIP 항목을 풀 수 없습니다')
    }
  }

  private readDirectory(): void {
    const buffer = this.buffer
    if (buffer.length < 22) throw new ZipError('ZIP 파일이 아니거나 끝이 잘렸습니다')
    // 끝에서부터 "목록의 끝" 표시를 찾는다 (뒤에 주석이 붙을 수 있다: 최대 65,535바이트)
    let end = -1
    for (let at = buffer.length - 22; at >= Math.max(0, buffer.length - 22 - 0xffff); at--) {
      if (buffer.readUInt32LE(at) === END_SIGNATURE) {
        end = at
        break
      }
    }
    if (end === -1) throw new ZipError('ZIP 파일이 아니거나 끝이 잘렸습니다')

    let count = buffer.readUInt16LE(end + 10)
    let size = buffer.readUInt32LE(end + 12)
    let offset = buffer.readUInt32LE(end + 16)
    // ZIP64: 숫자가 칸을 넘치면 따로 적어 둔 곳에서 읽는다
    if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
      const locator = end - 20
      if (locator >= 0 && buffer.readUInt32LE(locator) === ZIP64_LOCATOR_SIGNATURE) {
        const record = u64(buffer, locator + 8)
        if (record + 56 <= buffer.length && buffer.readUInt32LE(record) === ZIP64_END_SIGNATURE) {
          count = u64(buffer, record + 32)
          size = u64(buffer, record + 40)
          offset = u64(buffer, record + 48)
        }
      }
    }
    if (offset + size > buffer.length) throw new ZipError('ZIP 목록의 자리가 잘못되었습니다')

    let at = offset
    for (let index = 0; index < Math.min(count, ENTRY_LIMIT); index++) {
      if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== ENTRY_SIGNATURE) break
      const flags = buffer.readUInt16LE(at + 8)
      const nameLength = buffer.readUInt16LE(at + 28)
      const extraLength = buffer.readUInt16LE(at + 30)
      const commentLength = buffer.readUInt16LE(at + 32)
      const next = at + 46 + nameLength + extraLength + commentLength
      if (next > buffer.length) break
      const entry: ZipEntry = {
        // 비트 11 이 꺼져 있으면 CP437 이지만, 문서 안의 파일 이름은 영문이라 latin1 로 읽어도 같다
        name: buffer.toString(flags & 0x800 ? 'utf8' : 'latin1', at + 46, at + 46 + nameLength),
        method: buffer.readUInt16LE(at + 10),
        compressedSize: buffer.readUInt32LE(at + 20),
        size: buffer.readUInt32LE(at + 24),
        offset: buffer.readUInt32LE(at + 42),
        encrypted: (flags & 1) !== 0
      }
      // ZIP64 덧붙임 칸(0x0001): 넘친 숫자만 차례로 들어 있다 (크기 → 압축 크기 → 자리)
      let extra = at + 46 + nameLength
      const extraEnd = extra + extraLength
      while (extra + 4 <= extraEnd) {
        const id = buffer.readUInt16LE(extra)
        const length = buffer.readUInt16LE(extra + 2)
        let field = extra + 4
        if (id === 0x0001) {
          const fieldEnd = Math.min(field + length, extraEnd)
          if (entry.size === 0xffffffff && field + 8 <= fieldEnd) {
            entry.size = u64(buffer, field)
            field += 8
          }
          if (entry.compressedSize === 0xffffffff && field + 8 <= fieldEnd) {
            entry.compressedSize = u64(buffer, field)
            field += 8
          }
          if (entry.offset === 0xffffffff && field + 8 <= fieldEnd) entry.offset = u64(buffer, field)
          break
        }
        extra += 4 + length
      }
      // 같은 이름이 두 번 나오면 먼저 나온 것을 쓴다
      const key = entry.name.toLowerCase()
      if (!this.entries.has(key)) this.entries.set(key, entry)
      at = next
    }
  }
}
