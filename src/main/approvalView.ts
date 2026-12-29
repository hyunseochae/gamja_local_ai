/** 승인 카드에 보여 줄 "실행 내용 미리보기"를 만든다. */
import fs from 'node:fs'
import { MAIL_BODY_MAX, MAIL_SUBJECT_MAX } from '@shared/mail'
import { deviceName } from '@shared/platform'
import { baseName, describeTool, folderName, parentPath, shortenPath } from '@shared/toolLabels'
import type { ApprovalDetail, ApprovalRequest } from '@shared/types'
import { saidByUser } from './grounding'

const PREVIEW_LINES = 12
const PREVIEW_CHARS = 700

function preview(content: string): { value: string; note: string } {
  const lines = content.split(/\r?\n/)
  let value = lines.slice(0, PREVIEW_LINES).join('\n')
  if (value.length > PREVIEW_CHARS) value = value.slice(0, PREVIEW_CHARS)
  const cut = value.length < content.length
  return {
    value: cut ? value + '\n…' : value,
    note: `${lines.length.toLocaleString('ko-KR')}줄 · ${content.length.toLocaleString('ko-KR')}자`
  }
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) + '…' : value
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function exists(target: string): boolean {
  try {
    return fs.existsSync(target)
  } catch {
    return false
  }
}

export function buildApprovalRequest(
  requestId: string,
  callId: string,
  tool: string,
  args: Record<string, unknown>,
  home: string,
  /** 사용자가 채팅에서 한 말들. 주면, 거기에 없는 메일 주소를 카드에서 따로 알린다 */
  said?: readonly string[],
  /** senders = 고를 수 있는 보내는 메일 계정들, callName = 감자가 사용자를 부르는 이름 */
  options: { senders?: readonly string[]; callName?: string } = {}
): ApprovalRequest {
  const description = describeTool(tool, args)
  // 화면에 보이는 경로는 완성형(NFC)으로: macOS 의 실경로는 한글이 자모로 풀려(NFD) 있을 수 있다
  const show = (value: unknown): string => shortenPath(str(value), home).normalize('NFC')
  const details: ApprovalDetail[] = []
  let summary = description.label

  switch (tool) {
    case 'write_file': {
      const content = str(args.content)
      const { value, note } = preview(content)
      details.push({ kind: 'path', label: '파일', value: show(args.path) })
      if (exists(str(args.path))) details.push({ kind: 'warning', value: '이미 있는 파일이에요. 내용을 덮어씁니다.' })
      details.push({ kind: 'code', label: '쓸 내용', value, note })
      summary = `${baseName(str(args.path))} 파일을 ${exists(str(args.path)) ? '덮어써요' : '새로 만들어요'}`
      break
    }
    case 'append_file': {
      const { value, note } = preview(str(args.content))
      details.push({ kind: 'path', label: '파일', value: show(args.path) })
      details.push({ kind: 'code', label: '덧붙일 내용', value, note })
      summary = `${baseName(str(args.path))} 끝에 내용을 덧붙여요`
      break
    }
    case 'edit_file': {
      details.push({ kind: 'path', label: '파일', value: show(args.path) })
      const edits = Array.isArray(args.edits) ? args.edits : []
      edits.slice(0, 3).forEach((edit, index) => {
        const item = (edit ?? {}) as Record<string, unknown>
        details.push({
          kind: 'diff',
          label: edits.length > 1 ? `수정 ${index + 1}` : '수정',
          removed: clip(str(item.oldText), 320),
          added: clip(str(item.newText), 320)
        })
      })
      if (edits.length > 3) details.push({ kind: 'warning', value: `이 밖에 ${edits.length - 3}곳을 더 고쳐요.` })
      summary = `${baseName(str(args.path))} 파일 ${edits.length || ''}곳을 고쳐요`.replace('  ', ' ')
      break
    }
    case 'move_file':
    case 'copy_file': {
      const source = str(args.source)
      const destination = str(args.destination)
      details.push({ kind: 'path', label: '지금 위치', value: show(source) })
      details.push({ kind: 'path', label: tool === 'copy_file' ? '복사할 위치' : '옮길 위치', value: show(destination) })
      if (description.title === '이름 바꾸기') summary = `${baseName(source)} → ${baseName(destination)}`
      else summary = `${baseName(source)} 파일을 ${folderName(parentPath(destination))} 폴더로 ${tool === 'copy_file' ? '복사해요' : '옮겨요'}`
      break
    }
    case 'organize_files': {
      const moves = (Array.isArray(args.moves) ? args.moves : []) as { source: string; destination: string }[]
      const rules = (Array.isArray(args.rules) ? args.rules : []) as { folder: string; patterns: string[]; count: number }[]
      const used = rules.filter((rule) => rule.count > 0)
      const lines = used.map((rule) => {
        const names = moves.filter((move) => parentPath(move.destination).toLowerCase() === rule.folder.toLowerCase()).map((move) => baseName(move.source))
        const shown = names.slice(0, 2).join(', ') + (names.length > 2 ? ` 외 ${names.length - 2}개` : '')
        return `${folderName(rule.folder)} ← ${rule.count}개  ·  ${shown}`.normalize('NFC')
      })
      details.push({ kind: 'path', label: '정리할 폴더', value: show(args.path) })
      details.push({ kind: 'code', label: '옮길 내용', value: lines.join('\n'), note: `파일 ${moves.length.toLocaleString('ko-KR')}개` })
      // 어떤 파일이 어느 폴더로 가는지 전부 보여 주고, 옮기지 않을 파일은 여기서 뺄 수 있다
      details.push({
        kind: 'pick',
        field: 'skip',
        label: '옮길 파일',
        items: moves.map((move) => ({ name: baseName(move.source).normalize('NFC'), note: `→ ${folderName(parentPath(move.destination))}`.normalize('NFC') }))
      })
      const unmatched = typeof args.unmatched === 'number' ? args.unmatched : 0
      const deferred = typeof args.deferred === 'number' ? args.deferred : 0
      if (deferred > 0) details.push({ kind: 'warning', value: `한 번에 ${moves.length}개까지만 옮겨요. 나머지 ${deferred}개는 다시 정리해야 해요.` })
      else if (unmatched > 0) details.push({ kind: 'warning', value: `규칙에 해당하지 않는 파일 ${unmatched}개는 그대로 둬요.` })
      summary = `${folderName(str(args.path))} 폴더의 파일 ${moves.length}개를 ${used.length}개 폴더로 나눠 옮겨요`
      break
    }
    case 'move_files': {
      const moves = (Array.isArray(args.moves) ? args.moves : []) as { source: string; destination: string }[]
      const destination = str(args.destination)
      const from = str(args.from)
      details.push({ kind: 'path', label: '옮길 곳', value: show(destination) })
      if (from !== '') details.push({ kind: 'path', label: '지금 위치', value: show(from) })
      // 목록은 자르지 않는다: 무엇이 옮겨지는지 다 보고, 옮기지 않을 것은 여기서 뺀다
      details.push({
        kind: 'pick',
        field: 'skip',
        label: '옮길 파일',
        // 여러 폴더에서 모은 파일이면 어느 폴더의 것인지 함께 보여 준다
        items: moves.map((move) => ({ name: baseName(move.source).normalize('NFC'), note: from === '' ? folderName(parentPath(move.source)).normalize('NFC') : undefined }))
      })
      if (!exists(destination)) details.push({ kind: 'warning', value: `${folderName(destination)} 폴더가 아직 없어요. 새로 만들어서 옮겨요.` })
      const deferred = typeof args.deferred === 'number' ? args.deferred : 0
      if (deferred > 0) details.push({ kind: 'warning', value: `한 번에 ${moves.length}개까지만 옮겨요. 나머지 ${deferred}개는 다시 말해 주세요.` })
      const missing = Array.isArray(args.missing) ? args.missing.length : 0
      if (missing > 0) details.push({ kind: 'warning', value: `찾을 수 없는 파일 ${missing}개는 뺐어요.` })
      details.push({ kind: 'warning', value: '이름이 같은 파일이 이미 있으면 덮어쓰지 않고 그대로 둬요.' })
      summary = `파일 ${moves.length}개를 ${folderName(destination)} 폴더로 옮겨요`
      break
    }
    case 'delete_file':
    case 'delete_directory': {
      details.push({ kind: 'path', label: '대상', value: show(args.path) })
      details.push({ kind: 'warning', value: '휴지통으로 보내요. 필요하면 휴지통에서 되살릴 수 있어요.' })
      summary = `${baseName(str(args.path))} 항목을 휴지통으로 보내요`
      break
    }
    case 'run_shell': {
      details.push({ kind: 'code', label: '명령', value: clip(str(args.command), 1200) })
      details.push({ kind: 'path', label: '실행 위치', value: show(args.cwd) })
      summary = `이 ${deviceName(process.platform)}에서 명령을 실행해요`
      break
    }
    case 'send_email': {
      const to = (Array.isArray(args.to) ? args.to : []).map(String)
      const body = str(args.body)
      details.push({ kind: 'path', label: '받는 사람', value: to.join(', ') })
      // 사용자가 말한 적 없는 주소: 모델이 지어냈거나, 읽은 파일·검색 결과에 적혀 있던 주소다
      const unsaid = said ? to.filter((address) => !saidByUser(address, said)) : []
      if (unsaid.length > 0) {
        details.push({ kind: 'warning', value: `대화에서 알려 준 적이 없는 주소예요: ${unsaid.join(', ')}. 감자가 파일이나 검색 결과에서 가져왔을 수 있으니 맞는 주소인지 꼭 확인해 주세요.` })
      }
      // 계정이 둘 이상이면 어느 계정으로 보낼지 감자가 정하지 않는다: 사용자가 여기서 골라야 승인할 수 있다
      const senders = [...(options.senders ?? [])]
      if (senders.length > 1) details.push({ kind: 'choice', field: 'from', label: '어느 계정으로 보낼까요?', options: senders, value: senders.includes(str(args.from)) ? str(args.from) : '' })
      else details.push({ kind: 'path', label: '보내는 곳', value: str(args.from) })
      // 제목과 본문은 승인하기 전에 고칠 수 있다. 고친 글은 가드가 다시 검사하고, 그 글이 그대로 나간다.
      details.push({ kind: 'input', field: 'subject', label: '제목', value: str(args.subject), multiline: false, max: MAIL_SUBJECT_MAX })
      // 본문은 자르지 않는다: 보이지 않는 부분에 무엇이 실려 나가는지 모른 채 승인하게 해서는 안 된다
      details.push({ kind: 'input', field: 'body', label: '보낼 내용', value: body, multiline: true, max: MAIL_BODY_MAX })
      // 감자가 사용자를 부르는 호칭이 글에 남아 있다 (부르는 말은 grounding.ts 가 걷어 내고, 문장 속의 것만 남는다)
      const callName = options.callName ?? ''
      if (callName !== '' && `${str(args.subject)}\n${body}`.includes(callName)) {
        details.push({ kind: 'warning', value: `글에 "${callName}"이라는 말이 들어 있어요. 감자가 부르는 이름이라 받는 사람에게는 맞지 않을 수 있으니, 필요하면 위에서 고쳐 주세요.` })
      }
      details.push({ kind: 'warning', value: `이 ${deviceName(process.platform)} 밖으로 나가는 메일이에요. 받는 사람과 내용을 끝까지 확인해 주세요. 제목과 내용은 여기서 바로 고칠 수 있어요.` })
      summary = `${to[0] ?? ''}${to.length > 1 ? ` 외 ${to.length - 1}명` : ''}에게 메일을 보내요`
      break
    }
    case 'web_search': {
      details.push({ kind: 'path', label: '검색어', value: str(args.query) })
      details.push({ kind: 'warning', value: '검색어가 인터넷 검색 서비스로 전송돼요.' })
      summary = '인터넷에서 검색해요'
      break
    }
    case 'get_weather': {
      details.push({ kind: 'path', label: '지역', value: str(args.place) || '(정하지 않음)' })
      details.push({ kind: 'warning', value: '지역 이름이 인터넷 날씨 서비스로 전송돼요.' })
      summary = '인터넷에서 날씨를 가져와요'
      break
    }
    default: {
      let json: string
      try {
        json = JSON.stringify(args, null, 2)
      } catch {
        json = String(args)
      }
      details.push({ kind: 'code', label: '인자', value: clip(json, 900) })
      summary = `${tool} 도구를 실행해요`
    }
  }

  return { requestId, callId, tool, kind: description.kind, title: description.title, summary: summary.normalize('NFC'), details }
}
