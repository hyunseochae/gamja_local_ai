import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyFile, fileInfo, nameMatcher, READ_LIMIT_BYTES, readTextFile, searchFiles } from '../src/main/readTools'

let dir: string
const now = new Date()
const file = (name: string, content: string | Buffer = 'x'): string => {
  const target = path.join(dir, name)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
  return target
}

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'potatodesk-read-')))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('파일 읽기 (read_text_file)', () => {
  it('UTF-8 · BOM · UTF-16 · EUC-KR 로 저장된 한글을 모두 읽는다', async () => {
    const eucKr = Buffer.from([0xb0, 0xa8, 0xc0, 0xda]) // "감자"
    const cases: [string, Buffer][] = [
      ['utf8.txt', Buffer.from('감자', 'utf8')],
      ['bom.txt', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('감자', 'utf8')])],
      ['utf16.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('감자', 'utf16le')])],
      ['euckr.txt', eucKr]
    ]
    for (const [name, content] of cases) {
      const result = await readTextFile(file(name, content))
      expect(result.isError, name).toBe(false)
      expect(result.text.endsWith('\n\n감자'), name).toBe(true)
    }
  })

  it('앞·뒤 N줄만 읽을 수 있다', async () => {
    const target = file('lines.txt', Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n'))
    const head = await readTextFile(target, { head: 2 })
    expect(head.text).toContain('앞 2줄')
    expect(head.text.endsWith('line 1\nline 2')).toBe(true)
    const tail = await readTextFile(target, { tail: '3' })
    expect(tail.text.endsWith('line 48\nline 49\nline 50')).toBe(true)
  })

  it('큰 파일은 정해진 크기까지만 읽고 그렇게 알린다', async () => {
    const line = '가나다라마바사아자차카타파하 0123456789\n'
    const target = file('big.txt', line.repeat(Math.ceil((READ_LIMIT_BYTES * 2) / Buffer.byteLength(line))))
    const result = await readTextFile(target)
    expect(result.isError).toBe(false)
    expect(result.text.split('\n')[0]).toContain('앞부분 256KB만 읽었습니다')
    expect(Buffer.byteLength(result.text)).toBeLessThan(READ_LIMIT_BYTES + 500)
    // 뒤에서부터 읽으면 글자 중간에서 시작해도 깨지지 않는다
    const tail = await readTextFile(target, { tail: 1 })
    expect(tail.isError).toBe(false)
    expect(tail.text).not.toContain('\ufffd')
  })

  it('글이 아닌 파일·폴더·없는 파일은 내용 대신 이유를 돌려준다', async () => {
    const binary = await readTextFile(file('photo.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0, 1])))
    expect(binary.isError).toBe(true)
    expect(binary.text).toContain('글로 된 파일이 아니라서')
    expect((await readTextFile(dir)).text).toContain('list_directory')
    expect((await readTextFile(path.join(dir, 'nope.txt'))).isError).toBe(true)
    expect((await readTextFile(file('empty.txt', ''))).text).toContain('(빈 파일)')
  })
})

describe('이름으로 찾기 (search_files)', () => {
  it('패턴 표기를 너그럽게 받는다', () => {
    expect(nameMatcher('*.pdf')('보고서.PDF')).toBe(true)
    expect(nameMatcher('**/*.pdf')('a.pdf')).toBe(true)
    expect(nameMatcher('.pdf')('a.pdf')).toBe(true)
    expect(nameMatcher('회의')('3월 회의록.docx')).toBe(true)
    expect(nameMatcher('보고서*.pdf')('분기 보고서 최종.PDF')).toBe(true)
    expect(nameMatcher('보고서*.pdf')('분기 보고서.hwp')).toBe(false)
    expect(nameMatcher('*.pdf')('a.pdf.bak')).toBe(false)
    expect(nameMatcher('*')('아무 이름')).toBe(true)
    expect(nameMatcher('a.b')('axb')).toBe(false)
    // macOS 에서 만든 파일은 한글 이름이 자모로 풀려(NFD) 있다
    expect(nameMatcher('회의')('3월 회의록.docx'.normalize('NFD'))).toBe(true)
    expect(nameMatcher('회의*'.normalize('NFD'))('회의록.docx')).toBe(true)
  })

  it('별표가 어디에 붙든, 이름에 그 글자가 들어 있으면 찾는다', () => {
    // gemma4:e4b 가 "대학교가 포함된 파일 찾아줘" 에 실제로 쓴 패턴은 "대학교*" 였고, 이름은 모두 "○○대학교 …" 꼴이었다
    const names = ['(붙임) 강원대학교 장학금 안내.hwp', '2026 서울대학교 성적증명서.pdf', '강원대학교_입학원서.pdf', '대학교 목록.xlsx', '부산대학교 합격통지서.pdf'.normalize('NFD')]
    for (const pattern of ['대학교', '대학교*', '*대학교', '*대학교*', '대학교.*', '*대학교*.*', '**/대학교*', ' 대학교 ']) {
      for (const name of names) expect(nameMatcher(pattern)(name), `${pattern} ↔ ${name.normalize('NFC')}`).toBe(true)
      expect(nameMatcher(pattern)('고등학교 생활기록부.pdf'), pattern).toBe(false)
    }
    expect(nameMatcher('강원대학교*')('(붙임) 강원대학교 장학금 안내.hwp')).toBe(true)
    expect(nameMatcher('강원대학교*')('2026 서울대학교 성적증명서.pdf')).toBe(false)
    expect(nameMatcher('보고서*')('분기 보고서.pdf')).toBe(true)
    // 확장자가 붙은 패턴은 확장자까지 맞아야 한다
    expect(nameMatcher('*대학교*.pdf')('강원대학교_입학원서.pdf')).toBe(true)
    expect(nameMatcher('*대학교*.pdf')('(붙임) 강원대학교 장학금 안내.hwp')).toBe(false)
    // 띄어쓰기가 달라도 찾는다
    expect(nameMatcher('강원 대학교')('강원대학교_입학원서.pdf')).toBe(true)
    expect(nameMatcher('서울대학교성적증명서')('2026 서울대학교 성적증명서.pdf')).toBe(true)
    // 글자 그대로 견준다 (정규식 기호가 뜻을 갖지 않는다)
    expect(nameMatcher('(붙임)')('(붙임) 강원대학교 장학금 안내.hwp')).toBe(true)
    expect(nameMatcher('a+b')('aab.txt')).toBe(false)
  })

  it('하위 폴더까지 찾되, 무거운 폴더·숨김 폴더·읽으면 안 되는 곳은 들어가지 않는다', async () => {
    file('top.pdf')
    file('docs/deep/report.pdf')
    file('docs/memo.txt')
    file('node_modules/pkg/readme.pdf')
    file('.git/objects/x.pdf')
    file('secret/key.pdf')
    const secret = path.join(dir, 'secret')
    const result = await searchFiles(dir, '*.pdf', { now, canRead: (target) => !target.startsWith(secret) })
    expect(result.isError).toBe(false)
    expect(result.text).toContain('2개 찾음')
    expect(result.text).toContain(path.join(dir, 'top.pdf'))
    expect(result.text).toContain(path.join(dir, 'docs', 'deep', 'report.pdf'))
    expect(result.text).not.toContain('readme.pdf')
    expect(result.text).not.toContain('x.pdf')
    expect(result.text).not.toContain('key.pdf')
  })

  it('macOS: 앱 데이터(~/Library)와 꾸러미(.app) 안으로는 내려가지 않는다', async () => {
    file('Documents/report.pdf')
    file('Library/Caches/cache.pdf')
    file('Apps/Preview.app/Contents/Resources/help.pdf')
    file('Windows/notes.pdf') // macOS 에서는 평범한 폴더 이름이다
    const mac = await searchFiles(dir, '*.pdf', { now, canRead: () => true, platform: 'darwin', home: dir })
    expect(mac.text).toContain('2개 찾음')
    expect(mac.text).toContain(path.join(dir, 'Documents', 'report.pdf'))
    expect(mac.text).toContain(path.join(dir, 'Windows', 'notes.pdf'))
    // 꾸러미 자체는 이름으로 찾을 수 있고, 직접 지정한 폴더 안은 찾는다
    const app = await searchFiles(dir, 'Preview', { now, canRead: () => true, platform: 'darwin', home: dir })
    expect(app.text).toContain(`[DIR] ${path.join(dir, 'Apps', 'Preview.app')}`)
    const library = await searchFiles(path.join(dir, 'Library'), '*.pdf', { now, canRead: () => true, platform: 'darwin', home: dir })
    expect(library.text).toContain('cache.pdf')
    // Windows 에서는 Windows 폴더를 건너뛰고, Library 는 평범한 폴더다
    const win = await searchFiles(dir, '*.pdf', { now, canRead: () => true, platform: 'win32', home: dir })
    expect(win.text).not.toContain('notes.pdf')
    expect(win.text).toContain('cache.pdf')
  })

  it('폴더 이름도 찾고, 많으면 정해진 개수만 보여 준다', async () => {
    for (let i = 0; i < 12; i++) file(`프로젝트 ${i}/note.txt`)
    const result = await searchFiles(dir, '프로젝트', { now, canRead: () => true, limit: 5 })
    expect(result.text).toContain('12개 찾음')
    expect(result.text.match(/\[DIR\]/g)).toHaveLength(5)
    expect(result.text).toContain('더 오래된 7개는 생략')
  })

  it('없으면 없다고, 폴더가 아니면 오류로 알린다', async () => {
    expect((await searchFiles(dir, '*.hwp', { now, canRead: () => true })).text).toContain('맞는 파일이 없습니다')
    expect((await searchFiles(file('a.txt'), '*', { now, canRead: () => true })).isError).toBe(true)
  })
})

describe('정보 보기 · 복사', () => {
  it('크기와 날짜를 알려 준다', async () => {
    const info = await fileInfo(file('a.txt', 'hello'))
    expect(info.text).toContain('종류: 파일')
    expect(info.text).toContain('크기: 5B')
    expect((await fileInfo(dir)).text).toContain('종류: 폴더')
    expect((await fileInfo(path.join(dir, 'nope'))).isError).toBe(true)
  })

  it('새 이름으로, 또는 폴더 안으로 복사하고 원본은 그대로 둔다', async () => {
    const source = file('from/a.txt', 'hello')
    const renamed = path.join(dir, 'to', 'b.txt')
    expect((await copyFile(source, renamed)).isError).toBe(false)
    expect(fs.readFileSync(renamed, 'utf8')).toBe('hello')
    expect((await copyFile(source, path.join(dir, 'to'))).isError).toBe(false)
    expect(fs.readFileSync(path.join(dir, 'to', 'a.txt'), 'utf8')).toBe('hello')
    expect(fs.existsSync(source)).toBe(true)
  })

  it('같은 이름이 있으면 덮어쓰지 않고, 폴더는 복사하지 않는다', async () => {
    const source = file('a.txt', 'new')
    const existing = file('to/a.txt', 'old')
    const result = await copyFile(source, existing)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('이미 있어서')
    expect(fs.readFileSync(existing, 'utf8')).toBe('old')
    expect((await copyFile(path.join(dir, 'to'), path.join(dir, 'to2'))).isError).toBe(true)
  })
})
