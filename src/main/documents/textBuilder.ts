/**
 * 뽑은 글을 모으는 곳 — 문단은 한 줄로, 표는 줄마다 칸을 " | " 로 이어 적는다.
 *
 * 어느 형식이든(한글 · 워드 · 파워포인트) 같은 모양의 글이 나오게, 형식별 해석기는 "문단이 왔다 · 표가 열렸다 ·
 * 칸이 열렸다"만 알리고 글로 엮는 일은 여기서 한다.
 */

interface Table {
  /** 줄 → 칸 → 칸 안의 문단들 */
  rows: string[][][]
}

/** 줄 끝 공백과 글 사이의 보이지 않는 문자를 정리한다 */
function tidy(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b\ufeff]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+$/gm, '')
    .replace(/^\n+|\n+$/g, '')
}

export class TextBuilder {
  private readonly lines: string[] = []
  private readonly tables: Table[] = []
  private size = 0
  /** 상한을 넘겨서 그 뒤의 글을 버렸다 */
  full = false

  /**
   * @param limit 모으는 글자 수의 상한
   * @param fix 문단마다 글을 고쳐 주는 함수 (형식마다 다른 글자 바로잡기)
   */
  constructor(
    private readonly limit: number,
    private readonly fix: (text: string) => string = (text) => text
  ) {}

  /** 지금까지 모은 글자 수 */
  get length(): number {
    return this.size
  }

  /** 문단 하나. 빈 문단은 버린다 */
  paragraph(text: string): void {
    const clean = tidy(this.fix(text))
    if (clean === '') return
    const cell = this.openCell()
    if (cell) cell.push(clean)
    else this.emit(clean)
  }

  /** 구분하는 줄 ("[슬라이드 3]"). 앞에 빈 줄을 하나 둔다 */
  heading(text: string): void {
    while (this.tables.length > 0) this.endTable()
    if (this.lines.length > 0) this.emit('')
    this.emit(text)
  }

  beginTable(): void {
    this.tables.push({ rows: [] })
  }

  beginRow(): void {
    this.tables.at(-1)?.rows.push([])
  }

  beginCell(): void {
    const table = this.tables.at(-1)
    if (!table) return
    if (table.rows.length === 0) table.rows.push([])
    table.rows.at(-1)?.push([])
  }

  endTable(): void {
    const table = this.tables.pop()
    if (!table) return
    const rows = table.rows.map((row) => row.map((cell) => cell.filter((part) => part !== ''))).filter((row) => row.some((cell) => cell.length > 0))
    if (rows.length === 0) return
    // 칸이 하나뿐인 표는 글을 둘러싼 상자다: 문단을 그대로 한 줄씩 적는다
    const boxed = rows.every((row) => row.length <= 1)
    const out = boxed
      ? rows.flatMap((row) => row[0] ?? [])
      : rows.map((row) => {
          const cells = row.map((cell) => cell.join(' ').replace(/\s*\n\s*/g, ' '))
          // 줄 끝의 빈 칸은 적지 않는다 (가운데의 빈 칸은 열을 맞추려고 남긴다)
          while (cells.length > 1 && cells[cells.length - 1] === '') cells.pop()
          return cells.join(' | ')
        })
    const cell = this.openCell()
    for (const line of out) {
      if (cell) cell.push(line)
      else this.emit(line)
    }
  }

  /** 열린 표를 모두 닫고, 모은 글을 돌려준다 */
  toString(): string {
    while (this.tables.length > 0) this.endTable()
    return this.lines.join('\n')
  }

  /** 지금 글이 들어갈 칸: 가장 안쪽의, 칸이 열려 있는 표. 없으면 null (본문으로 간다) */
  private openCell(): string[] | null {
    for (let index = this.tables.length - 1; index >= 0; index--) {
      const cell = this.tables[index].rows.at(-1)?.at(-1)
      if (cell) return cell
    }
    return null
  }

  private emit(line: string): void {
    if (this.full) return
    if (this.size + line.length > this.limit) {
      // 상한을 넘기는 줄은 들어가는 만큼만 넣고, 그 뒤는 받지 않는다
      const room = this.limit - this.size
      if (room > 0) this.lines.push(line.slice(0, room))
      this.size = this.limit
      this.full = true
      return
    }
    this.lines.push(line)
    this.size += line.length + 1
  }
}
