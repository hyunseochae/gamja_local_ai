import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Guard, normalizeAllowedDirectories, normalizeReadBlocked } from '../src/main/guard'
import { copyFile, fileInfo, nameMatcher, nameScorer, READ_LIMIT_BYTES, readTextFile, romanize, searchFiles } from '../src/main/readTools'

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

  it('가드의 훑기용 판정(readWalk)이 있으면 하위 항목은 그것으로 묻는다', async () => {
    file('top.pdf')
    file('docs/deep/report.pdf')
    file('secret/key.pdf')
    file('docs/secret.pdf')
    const asked: string[] = []
    const result = await searchFiles(dir, '*.pdf', {
      now,
      // 훑기용 판정이 있으면 항목마다 canRead 를 부르지 않는다
      canRead: () => {
        throw new Error('canRead 를 불러서는 안 된다')
      },
      readWalk: (start) => ({
        root: start,
        allows: (parent, name) => {
          asked.push(path.join(parent, name))
          return name !== 'secret' && name !== 'secret.pdf'
        }
      })
    })
    expect(result.text).toContain('2개 찾음')
    expect(result.text).toContain(path.join(dir, 'top.pdf'))
    expect(result.text).toContain(path.join(dir, 'docs', 'deep', 'report.pdf'))
    expect(result.text).not.toContain('key.pdf')
    expect(result.text).not.toContain('secret.pdf')
    // 막힌 폴더의 안은 들여다보지도 않는다
    expect(asked).not.toContain(path.join(dir, 'secret', 'key.pdf'))
    // 시작 폴더를 읽을 수 없으면 찾지 않는다
    const refused = await searchFiles(dir, '*.pdf', { now, canRead: () => true, readWalk: () => null })
    expect(refused.isError).toBe(true)
    expect(refused.text).not.toContain('top.pdf')
  })

  it('실제 가드를 물려도 canRead 로 물었을 때와 같은 결과를 낸다', async () => {
    file('top.pdf')
    file('docs/deep/report.pdf')
    file('docs/보고서 모음/2026 보고서.pdf')
    file('vault/key.pdf')
    file('work/private/plan.pdf')
    for (let i = 0; i < 30; i++) file(`many/folder ${i}/sub/item ${i}.pdf`)
    const guard = new Guard(
      {
        allowedDirectories: normalizeAllowedDirectories([path.join(dir, 'work')], dir),
        readEverywhere: true,
        readBlocked: normalizeReadBlocked([path.join(dir, 'vault'), path.join(dir, 'work', 'private')], dir),
        requireApprovalFor: [],
        blockedCommands: []
      },
      dir
    )
    for (const pattern of ['*.pdf', '보고서', 'item 7']) {
      const slow = await searchFiles(dir, pattern, { now, canRead: (target) => guard.canRead(target) })
      const fast = await searchFiles(dir, pattern, { now, canRead: (target) => guard.canRead(target), readWalk: (start) => guard.readWalk(start) })
      expect(fast.text, pattern).toBe(slow.text)
    }
    const all = await searchFiles(dir, '*.pdf', { now, canRead: () => false, readWalk: (start) => guard.readWalk(start), limit: 100 })
    expect(all.text).toContain('34개 찾음')
    expect(all.text).not.toContain('key.pdf')
    // 허용 폴더 안은 차단 목록에 있어도 읽는다
    expect(all.text).toContain(path.join(dir, 'work', 'private', 'plan.pdf'))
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
    expect(result.text).toContain('나머지 7개는 생략')
  })

  it('낱말이 떨어져 있거나 순서가 달라도, 모두 들어 있으면 찾는다', () => {
    // gemma4:e4b 는 사용자가 한 말을 통째로 pattern 에 넣는다: "기사 기출문제 폴더 찾아줘" → "기사 기출문제"
    expect(nameMatcher('기사 기출문제')('2022년 기사필기 기출문제')).toBe(true)
    expect(nameMatcher('기출문제 기사')('2022년 기사필기 기출문제')).toBe(true)
    expect(nameMatcher('어드벤처디자인 과제 서식')('2023년 1학기 어드벤처디자인 교과목 지원 및 과제 공모 관련 서식')).toBe(true)
    expect(nameMatcher('기사 기출문제')('2022년 기사필기 요약')).toBe(false)
    expect(nameMatcher('분기 보고서*.pdf')('3분기 영업 보고서 최종.pdf')).toBe(true)
    expect(nameMatcher('분기 보고서*.pdf')('3분기 영업 보고서 최종.hwp')).toBe(false)
    // 낱말이 그대로 이어져 있는 이름이 더 잘 맞는 이름이다
    const score = nameScorer('강원 대학교')
    expect(score('강원대학교_입학원서.pdf')).toBeGreaterThan(score('강원도 소재 대학교 목록.xlsx'))
    expect(score('강원도 소재 대학교 목록.xlsx')).toBeGreaterThan(score('강원도 여행.txt'))
    expect(score('강원도 여행.txt')).toBeGreaterThan(0)
    expect(score('서울 여행.txt')).toBe(0)
    // 한 글자짜리 낱말만 맞은 이름은 비슷한 이름으로 치지 않는다
    expect(nameScorer('팀 투두리스트')('한옥_팀플_최종')).toBe(0)
    expect(nameScorer('팀 투두리스트')('팀 투두리스트 백업')).toBeGreaterThanOrEqual(2)
  })

  it('낱말을 잇는 기호(_ - .)와 대소문자는 보지 않는다', () => {
    expect(nameMatcher('coding test')('coding_test')).toBe(true)
    expect(nameMatcher('codingtest')('coding_test')).toBe(true)
    expect(nameMatcher('team todo list')('TeamTodoList_project-final2')).toBe(true)
    expect(nameMatcher('K페어링')('2026 K-페어링(추천채용)_260721')).toBe(true)
    expect(nameMatcher('k-페어링 추천채용')('2026 K-페어링(추천채용)_260721')).toBe(true)
    expect(nameMatcher('report.pdf')('Report.PDF')).toBe(true)
  })

  it('"폴더" · "파일" 같은 말은 이름으로 견주지 않는다', () => {
    expect(nameMatcher('취준 폴더')('취준')).toBe(true)
    expect(nameMatcher('보고서 파일')('분기 보고서.pdf')).toBe(true)
    expect(nameMatcher('pdf 파일')('a.pdf')).toBe(true)
    // 그 말뿐이면 이름으로 본다
    expect(nameMatcher('폴더')('새 폴더')).toBe(true)
    expect(nameMatcher('폴더')('취준')).toBe(false)
  })

  it('쉼표로 나눈 것은 하나만 맞아도 찾는다', () => {
    expect(nameMatcher('게임허브, gamehub')('my_gamehub')).toBe(true)
    expect(nameMatcher('게임허브 | gamehub')('게임허브 기획서.hwp')).toBe(true)
    expect(nameMatcher('게임허브, gamehub')('gamepad')).toBe(false)
    expect(nameMatcher('*.pdf, *.hwp')('안내.hwp')).toBe(true)
    expect(nameMatcher('*.pdf, *.hwp')('안내.docx')).toBe(false)
    expect(nameMatcher('보고서,')('보고서.pdf')).toBe(true)
    expect(nameMatcher('보고서,')('메모.txt')).toBe(false)
    expect(nameMatcher(' , ')('아무 이름')).toBe(true)
  })

  it('한글 낱말은 로마자로 적은 이름과도 견준다', () => {
    expect(romanize('감자')).toBe('gamja')
    expect(romanize('사진')).toBe('sajin')
    expect(romanize('취준')).toBe('chwijun')
    // 한 글자 · 로마자로 3자 이하 · 한글이 아닌 글자가 섞인 낱말은 옮기지 않는다 (아무 이름에나 맞는다)
    expect(romanize('이')).toBeNull()
    expect(romanize('아이')).toBeNull()
    expect(romanize('k페어링')).toBeNull()
    expect(nameMatcher('감자')('gamja_ai')).toBe(true)
    expect(nameMatcher('감자 ai')('gamja_ai')).toBe(true)
    expect(nameMatcher('감자')('potato')).toBe(false)
  })

  it('폴더를 먼저 보여 주고, 파일이 밀려나지 않게 자리를 나눈다', async () => {
    file('보고서.pdf')
    for (let i = 0; i < 8; i++) file(`보고서 모음 ${i}/note.txt`)
    const result = await searchFiles(dir, '보고서', { now, canRead: () => true, limit: 5 })
    expect(result.text.split('\n')[0]).toContain('9개 찾음 (폴더 8개 · 파일 1개)')
    // 다섯 개가 모두 같은 폴더에 있어서 폴더 경로는 한 번만 적힌다
    expect(result.text.split('\n')[1]).toBe(`아래 5개는 모두 ${dir} 폴더 안에 있습니다:`)
    const kinds = result.text.split('\n').slice(2, 7).map((line) => line.slice(0, 6))
    expect(kinds).toEqual(['[DIR] ', '[DIR] ', '[DIR] ', '[DIR] ', '[FILE]'])
    expect(result.text).toContain('나머지 4개는 생략')
  })

  it('한 폴더에서 여럿을 찾으면 폴더 경로는 한 번만 적고 이름만 늘어놓는다', async () => {
    for (let i = 1; i <= 6; i++) file(`Downloads/IMG_000${i}.jpg`)
    file('Pictures/여행/IMG_0099.jpg')
    for (let i = 1; i <= 3; i++) file(`Desktop/IMG_100${i}.jpg`)
    const result = await searchFiles(dir, '*.jpg', { now, canRead: () => true })
    const lines = result.text.split('\n')
    expect(lines[0]).toContain('10개 찾음 (파일 10개)')
    expect(lines).toContain(`아래 6개는 모두 ${path.join(dir, 'Downloads')} 폴더 안에 있습니다:`)
    // 묶인 것은 이름만 (경로를 되풀이하지 않는다)
    expect(lines.filter((line) => /^\[FILE\] IMG_000\d\.jpg {2}\(/.test(line))).toHaveLength(6)
    expect(result.text).not.toContain(path.join(dir, 'Downloads', 'IMG_0001.jpg'))
    // 한 폴더에 서넛뿐이면 전과 같이 경로째 적는다 (모델이 그 경로를 그대로 다음 도구에 넘긴다)
    expect(result.text).toContain(`[FILE] ${path.join(dir, 'Pictures', '여행', 'IMG_0099.jpg')}  (`)
    expect(result.text).toContain(`[FILE] ${path.join(dir, 'Desktop', 'IMG_1002.jpg')}  (`)
    expect(result.text).not.toContain(`${path.join(dir, 'Desktop')} 폴더 안에`)
  })

  it('한 폴더에 몰려 있어 짧게 적히는 목록은 40개를 넘어도 모두 보여 준다', async () => {
    for (let i = 1; i <= 43; i++) file(`Downloads/IMG_${String(i).padStart(4, '0')}.jpg`)
    const result = await searchFiles(dir, '사진', { now, canRead: () => true })
    expect(result.text.split('\n')[0]).toContain('43개 찾음 (파일 43개)')
    expect(result.text.match(/\[FILE\]/g)).toHaveLength(43)
    expect(result.text).not.toContain('생략')
    // 경로째 적던 때의 3분의 1 길이다 (43줄 × 경로)
    expect(result.text.length).toBeLessThan(43 * 50 + 300)
  })

  it('여러 폴더에 흩어져 경로째 적히는 목록은 평소 개수(40개)까지만 보여 준다', async () => {
    for (let i = 1; i <= 60; i++) file(`자료 모음 ${i}/분기 영업 보고서 최종본 ${i}.pdf`)
    const result = await searchFiles(dir, '*.pdf', { now, canRead: () => true })
    expect(result.text.split('\n')[0]).toContain('60개 찾음')
    expect(result.text.match(/\[FILE\]/g)).toHaveLength(40)
    expect(result.text).toContain('나머지 20개는 생략')
    expect(result.text).not.toContain('폴더 안에 있습니다')
  })

  it('낱말이 모두 든 이름이 없으면 일부만 든 이름을 비슷한 것으로 보여 준다', async () => {
    file('gamja_ai/readme.md')
    file('프로젝트 계획.txt')
    file('메모.txt')
    const similar = await searchFiles(dir, '감자 프로젝트', { now, canRead: () => true })
    expect(similar.text.split('\n')[0]).toContain('낱말이 모두 든 이름은 없습니다')
    expect(similar.text).toContain(`[DIR] ${path.join(dir, 'gamja_ai')}`)
    expect(similar.text).toContain(`[FILE] ${path.join(dir, '프로젝트 계획.txt')}`)
    expect(similar.text).not.toContain('메모.txt')
    // 모두 든 이름이 있으면 그것만 보여 준다
    file('감자 프로젝트/a.txt')
    const exact = await searchFiles(dir, '감자 프로젝트', { now, canRead: () => true })
    expect(exact.text.split('\n')[0]).toContain('1개 찾음 (폴더 1개)')
    expect(exact.text).not.toContain('프로젝트 계획.txt')
    // 읽으면 안 되는 곳의 이름은 비슷한 것으로도 보여 주지 않는다
    file('secret/프로젝트 비밀.txt')
    const guarded = await searchFiles(dir, '고구마 프로젝트', { now, canRead: (target) => !target.startsWith(path.join(dir, 'secret')) })
    expect(guarded.text).not.toContain('비밀')
  })

  it('영어 이름을 함께 주면 둘 가운데 하나만 맞아도 찾는다', async () => {
    file('work/gamehub/index.html')
    file('work/data_structure/list.py')
    file('report.docx')
    file('report.pdf')
    const options = { now, canRead: () => true }
    expect((await searchFiles(dir, '게임허브', options)).text).toContain('맞는 파일이 없습니다')
    const hub = await searchFiles(dir, '게임허브', { ...options, also: 'gamehub' })
    expect(hub.text.split('\n')[0]).toContain('"게임허브" · "gamehub" 찾기')
    expect(hub.text).toContain(`[DIR] ${path.join(dir, 'work', 'gamehub')}`)
    expect((await searchFiles(dir, '자료구조', { ...options, also: 'Data Structure' })).text).toContain(`[DIR] ${path.join(dir, 'work', 'data_structure')}`)
    // 확장자를 적은 패턴이면 영어 이름도 그 확장자를 따른다
    const pdf = await searchFiles(dir, '보고서*.pdf', { ...options, also: 'report' })
    expect(pdf.text).toContain('report.pdf')
    expect(pdf.text).not.toContain('report.docx')
    // 같은 말을 되풀이했거나 비워 두면 없는 것과 같다
    expect((await searchFiles(dir, 'report', { ...options, also: 'Report' })).text.split('\n')[0]).toContain('"report" 찾기')
    expect((await searchFiles(dir, '*.docx', { ...options, also: ' ' })).text).toContain('1개 찾음')
    // 패턴에 든 글자를 잘라 적은 것은 다른 이름이 아니다: 그것으로 더 찾지 않는다
    file('XYZC3076.JPG')
    expect((await searchFiles(dir, '없는이름xyz', { ...options, also: 'xyz' })).text).toContain('맞는 파일이 없습니다')
    expect(nameScorer('SQL 실습', 'sql')('mysql_dump.sql')).toBeLessThan(1)
    // 사용자가 말한 이름으로 맞은 것이 영어 이름으로 맞은 것보다 먼저다
    const score = nameScorer('보고서', 'report')
    expect(score('분기 보고서.hwp')).toBeGreaterThan(score('report.docx'))
    expect(score('report.docx')).toBeGreaterThan(score('메모.txt'))
    file('보고서 옛것.txt')
    fs.utimesSync(path.join(dir, '보고서 옛것.txt'), new Date('2020-01-01'), new Date('2020-01-01'))
    const ordered = (await searchFiles(dir, '보고서', { ...options, also: 'report' })).text.split('\n')
    expect(ordered[1]).toContain('보고서 옛것.txt')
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
