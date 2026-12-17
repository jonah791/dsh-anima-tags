/**
 * dsh-anima-tags · CSV 后端（替代 danbooru-tags.exe）
 *
 * 为什么要有它：原 CLI 依赖的 exe 路径已不存在（2026-12-13 实测），
 * 而本机已有更全更新的标签库（danbooru-tags-data-zh，10.4 万条，带中文/别名/图数）。
 * 这里直接读 CSV，输出与 CLI **同形**（`{ group: [{tag,count,match_score,match_layer}] }`），
 * 上层工具面与轨迹逻辑零改动。
 *
 * 数据源：`csvDir` 下 general/artist/character/copyright/meta 五个 CSV，表头
 * `tag,category,aliases,zh,count,notes`（UTF-8 BOM）。
 */
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { TagQueryArgs, TagRandomArgs, TagsRunResult } from './pure.ts'

interface Row {
  tag: string
  category: number
  aliases: string
  zh: string
  count: number
  notes: string
}

/** group 名 → 文件名（`series` 与 `copyright` 都指作品分类） */
const GROUP_FILES: Record<string, string> = {
  general: 'general.csv',
  artist: 'artist.csv',
  character: 'character.csv',
  copyright: 'copyright.csv',
  series: 'copyright.csv',
  meta: 'meta.csv',
}

const cache = new Map<string, Row[]>()

/** 最小 CSV 解析：支持双引号包裹与 "" 转义（notes 里有逗号） */
function splitCsv(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let inQ = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQ) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++ } else { inQ = false }
      } else cur += ch
    } else if (ch === '"') inQ = true
    else if (ch === ',') { out.push(cur); cur = '' }
    else cur += ch
  }
  out.push(cur)
  return out
}

function loadGroup(dir: string, group: string): Row[] {
  const key = `${dir}::${group}`
  const hit = cache.get(key)
  if (hit) return hit
  const file = GROUP_FILES[group]
  if (!file) return []
  const p = join(dir, file)
  if (!existsSync(p)) return []
  const text = readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
  const lines = text.split(/\r?\n/)
  const rows: Row[] = []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (line === undefined || !line.trim()) continue
    const c = splitCsv(line)
    if (c.length < 6) continue
    rows.push({
      tag: (c[0] ?? '').trim().toLowerCase(),
      category: Number(c[1]) || 0,
      aliases: c[2] ?? '',
      zh: c[3] ?? '',
      count: Number(c[4]) || 0,
      notes: c[5] ?? '',
    })
  }
  cache.set(key, rows)
  return rows
}

/** 归一化：下划线/空格/大小写不敏感（Anima prompt 用空格，库存下划线） */
const norm = (s: string): string => s.trim().toLowerCase().replace(/[\s_]+/g, '_')

function scoreOf(mode: string, tag: string, keyword: string): { score: number; layer: string } | null {
  const t = norm(tag)
  const k = norm(keyword)
  if (t === k) return { score: 1000, layer: 'exact_tag' }
  if (mode === 'exact') return null
  if (t.startsWith(k)) return { score: 600, layer: 'prefix' }
  if (t.includes(k)) return { score: 300, layer: 'fuzzy' }
  // 中文与别名也参与匹配（这是新库相对旧 exe 的增益）
  return null
}

function matchedByZh(r: Row, keyword: string): boolean {
  const k = keyword.trim()
  return r.zh === k || r.zh.includes(k) || r.aliases.split('|').some((a) => a.trim() === k)
}

function toEntry(r: Row, score: number, layer: string): Record<string, unknown> {
  return {
    tag: r.tag,
    count: r.count,
    match_score: score,
    match_layer: layer,
    ...(r.zh ? { zh: r.zh } : {}),
    ...(r.notes ? { notes: r.notes } : {}),
  }
}

/** 查询：与 CLI 的 anima_tag 同形 */
export function queryTags(dir: string, args: TagQueryArgs): TagsRunResult {
  const group = (args.group ?? 'general').trim().toLowerCase()
  const groups = group === 'all' ? Object.keys(GROUP_FILES) : [group]
  const keyword = (args.keyword ?? args.prefix ?? '').trim()
  const mode = (args.matchMode ?? 'auto').trim().toLowerCase()
  const limit = args.limit ?? 20
  const minCount = args.minCount ?? 0

  const out: Record<string, unknown[]> = {}
  for (const g of groups) {
    const rows = loadGroup(dir, g)
    const hits: Array<{ r: Row; score: number; layer: string }> = []
    for (const r of rows) {
      if (r.count < minCount) continue
      if (keyword) {
        const s = scoreOf(mode, r.tag, keyword)
        if (s) { hits.push({ r, ...s }); continue }
        if (matchedByZh(r, keyword)) hits.push({ r, score: 200, layer: 'zh_or_alias' })
      } else {
        hits.push({ r, score: 1, layer: 'list' })
      }
    }
    hits.sort((a, b) => b.score - a.score || b.r.count - a.r.count)
    const sliced = hits.slice(0, limit)
    if (sliced.length) out[g] = sliced.map((h) => toEntry(h.r, h.score, h.layer))
  }

  if (Object.keys(out).length === 0) {
    return { ok: false, data: null, raw: '', stderr: `未找到标签：${keyword || '(空)'}` }
  }
  return { ok: true, data: out, raw: JSON.stringify(out), stderr: '' }
}

/** 随机抽卡：与 CLI 的 anima_tag_random 同形 */
export function randomTags(dir: string, args: TagRandomArgs): TagsRunResult {
  const group = (args.group ?? 'general').trim().toLowerCase()
  const pool = loadGroup(dir, group).filter((r) => r.count > 0)
  if (!pool.length) return { ok: false, data: null, raw: '', stderr: `分组为空：${group}` }
  const n = Math.max(1, Math.min(args.count ?? 1, 50))
  const limitPool = args.limit ? pool.slice(0, args.limit) : pool
  const picked: Row[] = []
  const used = new Set<number>()
  while (picked.length < n && used.size < limitPool.length) {
    const i = Math.floor(Math.random() * limitPool.length)
    if (used.has(i)) continue
    used.add(i)
    const row = limitPool[i]
    if (row === undefined) continue
    picked.push(row)
  }
  const out = { [group]: picked.map((r) => toEntry(r, 1, 'random')) }
  return { ok: true, data: out, raw: JSON.stringify(out), stderr: '' }
}
