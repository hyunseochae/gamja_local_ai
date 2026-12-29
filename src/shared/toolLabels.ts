/** 도구 호출을 사람이 읽는 한국어 문구로 바꾼다. (채팅 칩 · 감자 말풍선 · 승인 카드 제목) */
import type { ToolKind } from './types'

const FRIENDLY_FOLDERS: Record<string, string> = {
  downloads: '다운로드',
  desktop: '바탕화면',
  documents: '문서',
  pictures: '사진',
  music: '음악',
  videos: '동영상',
  // macOS 의 동영상 폴더
  movies: '동영상'
}

export function baseName(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '')
  return trimmed.split(/[\\/]/).pop() || trimmed || value
}

export function parentPath(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '')
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return index <= 0 ? '' : trimmed.slice(0, index)
}

/** Downloads → 다운로드 처럼 익숙한 폴더는 한국어 이름으로 */
export function folderName(value: string): string {
  const name = baseName(value)
  return FRIENDLY_FOLDERS[name.toLowerCase()] ?? name
}

/** 홈 폴더를 ~ 로 줄여 보여 준다. */
export function shortenPath(value: string, home: string): string {
  if (home && value.toLowerCase().startsWith(home.toLowerCase())) {
    const rest = value.slice(home.length)
    if (rest === '' || rest.startsWith('/') || rest.startsWith('\\')) return '~' + rest
  }
  return value
}

function clip(value: string, max: number): string {
  const oneLine = value.replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? oneLine.slice(0, max - 1) + '…' : oneLine
}

/** 화면에 보여 줄 글로 다듬는다. macOS 에서 자모로 풀려(NFD) 저장된 한글 이름은 완성형으로 모아야 길이를 재고 자를 수 있다 */
function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value !== '' ? value.normalize('NFC') : fallback
}

export interface ToolDescription {
  kind: ToolKind
  /** 승인 카드 제목 */
  title: string
  /** 채팅 칩에 쓰는 한 줄 */
  label: string
  /** 감자 말풍선에 쓰는 진행 문구 */
  progress: string
}

export function describeTool(name: string, args: Readonly<Record<string, unknown>>): ToolDescription {
  const file = clip(baseName(text(args.path, '파일')), 28)
  const folder = clip(folderName(text(args.path, '폴더')), 22)

  switch (name) {
    case 'list_directory': {
      const days = Number(args.days)
      if (Number.isFinite(days) && days >= 1) {
        const period = days < 2 ? '오늘' : `최근 ${Math.floor(days)}일`
        return { kind: 'list', title: '폴더 살펴보기', label: `${folder} 폴더에서 ${period} 파일 찾기`, progress: `${folder} 폴더에서 ${period} 파일 찾는 중...` }
      }
      return { kind: 'list', title: '폴더 살펴보기', label: `${folder} 폴더 살펴보기`, progress: `${folder} 폴더 살펴보는 중...` }
    }
    case 'list_directory_with_sizes':
      return { kind: 'list', title: '폴더 살펴보기', label: `${folder} 폴더 살펴보기`, progress: `${folder} 폴더 살펴보는 중...` }
    case 'directory_tree':
      return { kind: 'list', title: '폴더 구조 보기', label: `${folder} 폴더 구조 살펴보기`, progress: `${folder} 폴더 구조 살펴보는 중...` }
    case 'list_allowed_directories':
      return { kind: 'info', title: '접근 가능한 폴더 확인', label: '접근 가능한 폴더 확인', progress: '접근 가능한 폴더 확인하는 중...' }
    case 'read_file':
    case 'read_text_file':
    case 'read_media_file':
      return { kind: 'read', title: '파일 읽기', label: `${file} 읽기`, progress: `${file} 읽는 중...` }
    case 'describe_image':
      return { kind: 'image', title: '이미지 보기', label: `${file} 보기`, progress: `${file} 보는 중...` }
    case 'read_multiple_files': {
      const count = Array.isArray(args.paths) ? args.paths.length : 0
      return { kind: 'read', title: '파일 읽기', label: `파일 ${count}개 읽기`, progress: `파일 ${count}개 읽는 중...` }
    }
    case 'get_file_info':
      return { kind: 'info', title: '정보 확인', label: `${file} 정보 확인`, progress: `${file} 정보 확인하는 중...` }
    case 'search_documents': {
      const query = clip(String(args.query ?? ''), 24)
      return { kind: 'search', title: '문서 내용 찾기', label: `"${query}" 내용 찾기`, progress: '문서 내용에서 찾는 중...' }
    }
    case 'search_files': {
      const pattern = clip(text(args.pattern, '파일'), 20)
      return { kind: 'search', title: '파일 찾기', label: `"${pattern}" 찾기`, progress: `${folder} 폴더에서 찾는 중...` }
    }
    case 'write_file':
      return { kind: 'write', title: '파일 쓰기', label: `${file} 쓰기`, progress: `${file} 쓰는 중...` }
    case 'append_file':
      return { kind: 'write', title: '파일에 덧붙이기', label: `${file}에 덧붙이기`, progress: `${file}에 덧붙이는 중...` }
    case 'edit_file':
      return { kind: 'edit', title: '파일 고치기', label: `${file} 고치기`, progress: `${file} 고치는 중...` }
    case 'create_directory':
      return { kind: 'mkdir', title: '폴더 만들기', label: `${folder} 폴더 만들기`, progress: `${folder} 폴더 만드는 중...` }
    case 'move_file': {
      const source = text(args.source, '파일')
      const destination = text(args.destination, '')
      const from = clip(baseName(source), 24)
      const sameFolder = parentPath(source).toLowerCase() === parentPath(destination).toLowerCase()
      if (sameFolder && destination !== '') {
        return { kind: 'move', title: '이름 바꾸기', label: `${from} → ${clip(baseName(destination), 24)}`, progress: `${from} 이름 바꾸는 중...` }
      }
      const to = destination === '' ? '' : ` → ${clip(folderName(parentPath(destination)), 18)}`
      return { kind: 'move', title: '파일 옮기기', label: `${from}${to}`, progress: `${from} 옮기는 중...` }
    }
    case 'move_files': {
      const count = Array.isArray(args.moves) ? args.moves.length : null
      const to = clip(folderName(text(args.destination, '폴더')), 18)
      const label = count === null ? `파일 여러 개 → ${to}` : count === 0 ? `옮길 파일 없음 → ${to}` : `파일 ${count}개 → ${to}`
      return { kind: 'move', title: '여러 파일 옮기기', label, progress: `${to} 폴더로 옮기는 중...` }
    }
    case 'organize_files': {
      const count = Array.isArray(args.moves) ? args.moves.length : null
      const label = count === null ? `${folder} 폴더 정리` : count === 0 ? `${folder} 폴더 정리 (옮길 파일 없음)` : `${folder} 폴더 정리 · 파일 ${count}개`
      return { kind: 'move', title: '폴더 정리', label, progress: `${folder} 폴더 정리하는 중...` }
    }
    case 'copy_file': {
      const from = clip(baseName(text(args.source, '파일')), 24)
      return { kind: 'copy', title: '파일 복사', label: `${from} 복사하기`, progress: `${from} 복사하는 중...` }
    }
    case 'delete_file':
    case 'delete_directory':
      return { kind: 'delete', title: '휴지통으로 보내기', label: `${file} 휴지통으로 보내기`, progress: `${file} 휴지통으로 보내는 중...` }
    case 'run_shell':
      return { kind: 'shell', title: '명령 실행', label: clip(text(args.command, '명령 실행'), 44), progress: '명령 실행하는 중...' }
    case 'get_weather': {
      const place = clip(text(args.place, ''), 18)
      return { kind: 'weather', title: '날씨 알아보기', label: place ? `${place} 날씨 알아보기` : '날씨 알아보기', progress: place ? `${place} 날씨 알아보는 중...` : '날씨 알아보는 중...' }
    }
    case 'web_search': {
      const query = clip(text(args.query, ''), 30)
      return { kind: 'web', title: '인터넷 검색', label: query ? `"${query}" 검색` : '인터넷 검색', progress: '인터넷에서 찾는 중...' }
    }
    case 'send_email': {
      const to = Array.isArray(args.to) ? args.to.map(String) : typeof args.to === 'string' ? [args.to] : []
      const who = to.length === 0 ? '' : clip(to[0], 26) + (to.length > 1 ? ` 외 ${to.length - 1}명` : '')
      return { kind: 'mail', title: '메일 보내기', label: who ? `${who}에게 메일 보내기` : '메일 보내기', progress: '메일 보내는 중...' }
    }
    default:
      return { kind: 'other', title: name, label: name, progress: `${name} 실행하는 중...` }
  }
}
