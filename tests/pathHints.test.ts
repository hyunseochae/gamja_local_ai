import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dropFolderWord, groundPaths } from '../src/main/pathHints'

let root: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'potato-paths-')))
  fs.mkdirSync(path.join(root, 'Documents', '회사'), { recursive: true })
  fs.mkdirSync(path.join(root, 'Desktop', '보관'), { recursive: true })
  fs.mkdirSync(path.join(root, 'Desktop', '새 폴더'), { recursive: true })
  fs.writeFileSync(path.join(root, 'Documents', '회사', '보고서.hwp'), 'x')
  fs.writeFileSync(path.join(root, 'Documents', '메모'), 'x')
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

const anywhere = { canRead: (): boolean => true }

describe('"○○ 폴더" 라는 말을 그대로 폴더 이름으로 쓴 경로 바로잡기', () => {
  it('그런 이름의 폴더가 없고 "폴더"를 뗀 폴더가 있으면 그것으로 바꾼다', () => {
    expect(dropFolderWord(path.join(root, 'Documents', '회사 폴더'), anywhere)).toBe(path.join(root, 'Documents', '회사'))
    expect(dropFolderWord(path.join(root, 'Desktop', '보관폴더'), anywhere)).toBe(path.join(root, 'Desktop', '보관'))
    // 경로 가운데의 마디도 본다
    expect(dropFolderWord(path.join(root, 'Documents', '회사 폴더', '보고서.hwp'), anywhere)).toBe(path.join(root, 'Documents', '회사', '보고서.hwp'))
  })

  it('정말 그런 이름의 폴더가 있으면 그대로 둔다', () => {
    const real = path.join(root, 'Desktop', '새 폴더')
    expect(dropFolderWord(real, anywhere)).toBe(real)
    // "새" 라는 폴더가 함께 있어도 마찬가지다
    fs.mkdirSync(path.join(root, 'Desktop', '새'))
    expect(dropFolderWord(real, anywhere)).toBe(real)
  })

  it('둘 다 없거나(새로 만들 곳), "폴더"를 뗀 것이 폴더가 아니면 그대로 둔다', () => {
    const fresh = path.join(root, 'Desktop', '정리함 폴더')
    expect(dropFolderWord(fresh, anywhere)).toBe(fresh)
    const file = path.join(root, 'Documents', '메모 폴더')
    expect(dropFolderWord(file, anywhere)).toBe(file)
    // 상대 경로 · "폴더" 가 없는 경로는 건드리지 않는다
    expect(dropFolderWord('회사 폴더', anywhere)).toBe('회사 폴더')
    expect(dropFolderWord(path.join(root, 'Documents', '회사'), anywhere)).toBe(path.join(root, 'Documents', '회사'))
  })

  it('가드가 읽어도 된다고 한 폴더의 바로 아래만 들여다본다', () => {
    const probed: string[] = []
    const exists = (target: string): boolean => {
      probed.push(target)
      return fs.existsSync(target)
    }
    const target = path.join(root, 'Documents', '회사 폴더')
    // 읽을 수 없는 곳: 있는지 확인하지도 않고 그대로 둔다
    expect(dropFolderWord(target, { canRead: () => false, exists })).toBe(target)
    expect(probed).toEqual([])
    // 네트워크 경로처럼 가드가 거부하는 곳도 마찬가지다
    const share = '\\\\server\\share\\회사 폴더'
    expect(dropFolderWord(share, { canRead: (dir) => !dir.startsWith('\\\\'), exists })).toBe(share)
    expect(probed).toEqual([])
    expect(dropFolderWord(target, { canRead: (dir) => dir === path.join(root, 'Documents'), exists })).toBe(path.join(root, 'Documents', '회사'))
    expect(probed).toEqual([target])
  })

  it('도구 호출의 path · source · destination 을 고치고, 바뀐 것이 없으면 받은 호출을 그대로 돌려준다', () => {
    const call = { name: 'move_files', args: { path: path.join(root, 'Documents', '회사 폴더'), destination: path.join(root, 'Desktop', '보관 폴더'), pattern: '회사 폴더' } }
    expect(groundPaths(call, anywhere)).toEqual({
      name: 'move_files',
      // 경로가 아닌 인자(pattern)는 건드리지 않는다
      args: { path: path.join(root, 'Documents', '회사'), destination: path.join(root, 'Desktop', '보관'), pattern: '회사 폴더' }
    })
    const same = { name: 'list_directory', args: { path: path.join(root, 'Desktop', '새 폴더') } }
    expect(groundPaths(same, anywhere)).toBe(same)
    const other = { name: 'web_search', args: { query: '회사 폴더' } }
    expect(groundPaths(other, anywhere)).toBe(other)
  })
})
