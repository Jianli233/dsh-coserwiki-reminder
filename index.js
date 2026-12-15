/**
 * coserwiki（Coser百科）活动面板 · Host 半侧
 * - 定时抓取 https://coserwiki.com/events
 * - 优先从页面内嵌的 RSC/JSON 数据解析：活动名 / dateTime / 省市 / 场馆 /
 *   参演名单（participants + attendanceDays，含每位嘉宾的参演日期与角色），
 *   HTML 卡片只在 JSON 缺字段时兜底，站方改 class 名也不会整体失效
 * - 抓 https://coserwiki.com/rankings 建达人目录（500+ 位），并按需读
 *   /creators/<id> 词条：粉丝数 / 简介 / 抖音主页 / 完整参演日程
 * - 关注嘉宾参演的活动、手动关注的活动：按设置的提醒节点（默认提前 1 个月 / 1 周）提醒
 * - 对外提供 /coserwiki/data · /coserwiki/refresh · /coserwiki/read
 *          /coserwiki/reminders · /coserwiki/reminders/ack
 *          /coserwiki/settings · /coserwiki/calendar.ics
 *          /coserwiki/creators · /coserwiki/creator · /coserwiki/watch
 *          /coserwiki/follow · /coserwiki/followed · /coserwiki/avatar
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-coserwiki-reminder'
export const inject = { webServer: true }

const SITE = 'https://coserwiki.com/events'
const RANKINGS_SITE = 'https://coserwiki.com/rankings'
const CREATOR_SITE = 'https://coserwiki.com/creators/'
const INTERVAL_MS = 30 * 60 * 1000 // 30 分钟抓一次
const RETRY_MS = 5 * 60 * 1000 // 抓取失败后 5 分钟就重试，不吃满 30 分钟
const STATE_SCHEMA = 4
const STATE_DIR = path.join(os.homedir(), '.dsh', 'coserwiki-reminder')
const STATE_FILE = path.join(STATE_DIR, 'state.json')
const SETTINGS_FILE = path.join(STATE_DIR, 'settings.json')
const DIRECTORY_FILE = path.join(STATE_DIR, 'creators.json')
const CREATOR_CACHE_FILE = path.join(STATE_DIR, 'creator-details.json')
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) DSH-coserwiki-reminder/1.5.1'
// 达人榜一天看一次就够；词条页 6 小时；头像缓存 24 小时
const DIRECTORY_TTL = 12 * 60 * 60 * 1000
const CREATOR_TTL = 6 * 60 * 60 * 1000
const MAX_CREATOR_DETAILS = 120
const MAX_AVATAR_CACHE = 160
const MAX_FOLLOWED = 300

// 默认关注嘉宾；用户可以在「设置 → 漫展提醒」里改
const DEFAULT_WATCHED_GUESTS = ['egg258', '腥味猫罐', '兔娘', '害羞7', '听霜']
// 默认提醒节点（天）；同样可以在设置里改
const DEFAULT_REMINDER_DAYS = [30, 7]
const MAX_REMINDER_NODES = 6
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_GUESTS = 400
// 状态文件别无限长：只保留最近这么多条
const STATE_CAPS = { seen: 600, reminded: 300 }

/** 名字归一化：全角转半角、忽略大小写与空白，用来做关注匹配和去重 */
function foldName(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u200b-\u200d\ufeff]+/g, '')
}

/** 去重后的列表：默认按 foldName 比较，保留第一次出现的写法 */
function uniqueValues(values, normalize = foldName) {
  const out = []
  const seen = new Set()
  for (const raw of Array.isArray(values) ? values : []) {
    const value = String(raw || '').trim()
    if (!value) continue
    const key = normalize(value)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(value)
  }
  return out
}

function normalizeWatchlist(list) {
  const out = []
  const seen = new Set()
  for (const raw of Array.isArray(list) ? list : []) {
    const name = String(raw || '').trim().slice(0, 40)
    if (!name) continue
    const key = foldName(name)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(name)
    if (out.length >= 40) break
  }
  return out
}

/** 提醒节点：0–365 天、去重、从大到小、最多 6 个 */
function normalizeReminderDays(list) {
  const out = []
  for (const raw of Array.isArray(list) ? list : []) {
    const days = Math.round(Number(raw))
    if (!Number.isFinite(days) || days < 0 || days > 365) continue
    if (!out.includes(days)) out.push(days)
  }
  if (out.length === 0) return DEFAULT_REMINDER_DAYS.slice()
  return out.sort((a, b) => b - a).slice(0, MAX_REMINDER_NODES)
}

function readSettingsFile() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
  } catch {
    /* 还没保存过设置 */
    return null
  }
}

function loadWatchlist() {
  const parsed = readSettingsFile()
  const names = normalizeWatchlist(parsed && parsed.watchedGuests)
  return names.length > 0 ? names : DEFAULT_WATCHED_GUESTS.slice()
}

function loadReminderDays() {
  const parsed = readSettingsFile()
  if (!parsed || !Array.isArray(parsed.reminderDays) || parsed.reminderDays.length === 0) {
    return DEFAULT_REMINDER_DAYS.slice()
  }
  return normalizeReminderDays(parsed.reminderDays)
}

function saveSettings(names, days) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    const tmp = SETTINGS_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ watchedGuests: names, reminderDays: days }, null, 2), 'utf8')
    fs.renameSync(tmp, SETTINGS_FILE)
    return true
  } catch {
    return false
  }
}

let activeWatchlist = loadWatchlist()
let activeReminderDays = loadReminderDays()

/** 里程碑 id：d30 / d7 / d0 */
function milestoneKey(days) {
  return 'd' + days
}

/** 兼容 1.2 之前写下的 30d / 7d 记录 */
function hasMilestoneMark(marks, days) {
  if (!marks || typeof marks !== 'object') return false
  if (marks[milestoneKey(days)]) return true
  if (days === 30 && marks['30d']) return true
  if (days === 7 && marks['7d']) return true
  return false
}

/** 解析 d7 / 7d 两种写法 */
function parseMilestone(value) {
  const text = String(value || '').trim().toLowerCase()
  const match = text.match(/^d(\d{1,3})$/) || text.match(/^(\d{1,3})d$/)
  if (!match) return null
  const days = Number(match[1])
  if (!Number.isFinite(days) || days < 0 || days > 365) return null
  return days
}

/** 同一活动的分组键：站方把一场多地活动拆成多条记录时，按「活动名 + 开始日期」合并 */
function activityKey(event) {
  const title = foldName(event && event.title)
  const start = String((event && event.start) || '')
  return title && start ? title + '@' + start : ''
}

function watchKeys(list = activeWatchlist) {
  return new Map(list.map((name) => [foldName(name), name]))
}

function watchedCanonical(name, keys = watchKeys()) {
  return keys.get(foldName(name)) || ''
}

function emptyState() {
  return {
    schema: STATE_SCHEMA,
    seen: {},
    events: [],
    newIds: [],
    reminded: {},
    followed: {},
    initialized: false,
    updatedAt: '',
    lastAttemptAt: '',
    lastError: '',
  }
}

function readState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    // 结构变化时整份重来，避免把全部活动误报成“新”
    if (parsed.schema !== STATE_SCHEMA) return emptyState()
    return {
      schema: STATE_SCHEMA,
      seen: parsed.seen && typeof parsed.seen === 'object' ? parsed.seen : {},
      events: Array.isArray(parsed.events) ? parsed.events : [],
      reminded: parsed.reminded && typeof parsed.reminded === 'object' ? parsed.reminded : {},
      followed: parsed.followed && typeof parsed.followed === 'object' ? parsed.followed : {},
      initialized: parsed.initialized === true,
      newIds: Array.isArray(parsed.newIds) ? parsed.newIds : [],
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      lastAttemptAt: typeof parsed.lastAttemptAt === 'string' ? parsed.lastAttemptAt : '',
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : '',
    }
  } catch {
    return emptyState()
  }
}

function writeState(state) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    const tmp = STATE_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
    fs.renameSync(tmp, STATE_FILE)
  } catch {
    /* 写不了就算了，内存里还有 */
  }
}

/** 按数值大小留最近的 N 条，避免 seen / reminded 无限增长 */
function capMap(map, limit) {
  const keys = Object.keys(map || {})
  if (keys.length <= limit) return map || {}
  const scored = keys.map((key) => {
    const value = map[key]
    const score = typeof value === 'number'
      ? value
      : value && typeof value === 'object'
        ? Math.max(0, ...Object.values(value).filter((v) => typeof v === 'number'), 0)
        : 0
    return [key, score]
  })
  scored.sort((a, b) => b[1] - a[1])
  const kept = {}
  for (const [key] of scored.slice(0, limit)) kept[key] = map[key]
  return kept
}

function decodeEntities(value) {
  return String(value)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/\s+/g, ' ')
    .trim()
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

function todayKey() {
  const d = new Date()
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** 用日期自己算状态，不依赖站点的 phase 徽章 */
function statusFromDates(start, end) {
  const today = todayKey()
  if (!start) return ''
  if (end && start <= today && today <= end) return 'now'
  return start > today ? 'future' : 'past'
}

/** 从 dateTime 与 aria-label("1.1–1.3") 推出结束日期（HTML 兜底用） */
function resolveEnd(start, label) {
  if (!start) return ''
  const range = String(label || '').split(/[–—~-]/)
  if (range.length < 2) return start
  const part = range[1].match(/(\d{1,2})\s*\.\s*(\d{1,2})/)
  if (!part) return start
  const month = Number(part[1])
  const day = Number(part[2])
  if (!month || !day) return start
  const startYear = Number(start.slice(0, 4))
  const startMonth = Number(start.slice(5, 7))
  const year = month < startMonth ? startYear + 1 : startYear
  return `${year}-${pad2(month)}-${pad2(day)}`
}

function parseJsonString(raw) {
  try {
    return JSON.parse('"' + raw + '"')
  } catch {
    return raw
  }
}

function makeEvent(fields) {
  const start = fields.start || ''
  const end = fields.end || start
  return {
    id: fields.id,
    title: fields.title || '',
    province: fields.province || '',
    city: fields.city || '',
    venue: fields.venue || '',
    start,
    end,
    status: statusFromDates(start, end),
    special: fields.special === true,
    url: 'https://coserwiki.com/events/' + fields.id,
    guests: [],
    guestCount: 0,
    hasWatched: false,
    watchedNames: [],
    watchedDays: [],
    // 兼容旧版字段（早期只关注 egg258）
    hasEgg258: false,
    egg258Names: [],
    egg258Days: [],
  }
}

/**
 * 站点的 Next.js flight 数据里，JSON 是二次转义的（\"id\":\"…\"）。
 * 统一抹掉这一层，后续既可以用 JSON 正则，也能兼容旧版 HTML 卡片。
 */
function normalizePage(text) {
  return String(text).replace(/\\"/g, '"')
}

/**
 * 从内嵌 JSON 里读活动：先按对象整体扫描（新结构带 participants / attendanceDays），
 * 扫不到再退回字段顺序固定的老正则。
 */
function parsePayloadEvents(raw, watchedGuests = activeWatchlist) {
  const out = []
  const seen = new Set()
  const anchor = /\{"id":"([0-9a-f-]{36})","name":"((?:[^"\\]|\\.)*)","startsOn":"(\d{4}-\d{2}-\d{2})"/g
  let match
  while ((match = anchor.exec(raw))) {
    const obj = scanJsonValue(raw, match.index)
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue
    if (!obj.id || !obj.startsOn || seen.has(obj.id)) continue
    seen.add(obj.id)
    const event = makeEvent({
      id: obj.id,
      title: decodeEntities(String(obj.name || '')),
      start: obj.startsOn,
      end: obj.endsOn || obj.startsOn,
      province: decodeEntities(String(obj.province || '')),
      city: decodeEntities(String(obj.city || '')),
      venue: decodeEntities(String(obj.venue || '')),
    })
    attachPayloadRoster(event, obj, watchedGuests)
    out.push(event)
  }
  if (out.length > 0) return out

  // 老格式：字段顺序固定，没有 participants
  const re = /"id":"([0-9a-f-]{36})","name":"((?:[^"\\]|\\.)*)","startsOn":"(\d{4}-\d{2}-\d{2})","endsOn":"((?:\d{4}-\d{2}-\d{2})?)","province":"((?:[^"\\]|\\.)*)","city":"((?:[^"\\]|\\.)*)","venue":"((?:[^"\\]|\\.)*)"/g
  while ((match = re.exec(raw))) {
    out.push(makeEvent({
      id: match[1],
      title: decodeEntities(parseJsonString(match[2])),
      start: match[3],
      end: match[4],
      province: decodeEntities(parseJsonString(match[5])),
      city: decodeEntities(parseJsonString(match[6])),
      venue: decodeEntities(parseJsonString(match[7])),
    }))
  }
  return out
}

/**
 * 新结构里每个活动自带完整参演名单：
 * participants: [{id,name,avatarUrl,followers}]
 * attendanceDays: [{day, participants:[{id,role,remark}]}]
 * 顺手把关注嘉宾的参演日期算出来，名单里的人名也会补进达人目录。
 */
function attachPayloadRoster(event, obj, watchedGuests = activeWatchlist) {
  const keys = watchKeys(watchedGuests)
  const participants = Array.isArray(obj.participants) ? obj.participants : []
  const days = Array.isArray(obj.attendanceDays) ? obj.attendanceDays : []

  const attendance = new Map() // participantId -> [{ day, role, remark }]
  for (const day of days) {
    if (!day || !day.day) continue
    for (const person of Array.isArray(day.participants) ? day.participants : []) {
      if (!person || !person.id) continue
      const list = attendance.get(person.id) || []
      list.push({ day: String(day.day), role: String(person.role || ''), remark: String(person.remark || '') })
      attendance.set(person.id, list)
    }
  }

  const names = []
  const watchedNames = []
  const watchedDays = new Set()
  const watchedRoles = {}
  const seen = new Set()
  for (const person of participants) {
    const name = decodeEntities(String(person.name || '')).trim()
    if (!name) continue
    const key = foldName(name)
    if (!key || seen.has(key)) continue
    seen.add(key)
    names.push(name)
    const canonical = watchedCanonical(name, keys)
    if (!canonical) continue
    watchedNames.push(canonical)
    for (const item of attendance.get(person.id) || []) {
      watchedDays.add(item.day)
      const label = [item.role, item.remark].filter(Boolean).join(' · ')
      if (label) {
        const list = watchedRoles[canonical] || []
        list.push(item.day.slice(5).replace('-', '.') + ' ' + label)
        watchedRoles[canonical] = list
      }
    }
  }

  event.guests = names.slice(0, MAX_GUESTS)
  event.guestCount = names.length
  event.hasWatched = watchedNames.length > 0
  event.watchedNames = watchedNames
  event.watchedDays = [...watchedDays].sort()
  if (event.hasWatched && event.watchedDays.length === 0 && event.start) {
    event.watchedDays = [event.start]
  }
  event.watchedRoles = watchedRoles
  event.hasEgg258 = watchedNames.some((name) => foldName(name) === 'egg258')
  event.egg258Names = event.hasEgg258 ? ['egg258'] : []
  event.egg258Days = event.hasEgg258 ? event.watchedDays : []
}

/**
 * HTML 卡片兜底：站点改版后 JSON 结构若变化，至少还有卡片可读。
 * 每张卡片形如：<article class="IKaIaq_card" id="event-<uuid>"> … </article>
 */
function parseHtmlCards(raw) {
  const starts = [...raw.matchAll(/<article class="IKaIaq_card" id="event-([0-9a-f-]{36})"/g)]
  const out = []
  for (let i = 0; i < starts.length; i++) {
    const begin = starts[i].index
    const stop = i + 1 < starts.length ? starts[i + 1].index : raw.length
    const block = raw.slice(begin, stop)

    const link = block.match(/<h2[^>]*class="IKaIaq_title"[^>]*>[\s\S]*?<a[^>]+href="\/events\/[0-9a-f-]{36}[^"]*"[^>]*>([\s\S]*?)<\/a>/)
    if (!link) continue
    const title = decodeEntities(link[1].replace(/<[^>]*>/g, ''))
    if (!title) continue

    const timeTag = block.match(/<time[^>]*class="IKaIaq_date"[^>]*>/)
    const start = timeTag ? ((timeTag[0].match(/dateTime="(\d{4}-\d{2}-\d{2})"/) || [])[1] || '') : ''
    const label = timeTag ? ((timeTag[0].match(/aria-label="([^"]*)"/) || [])[1] || '') : ''

    // 新版是 <span class="IKaIaq_city">广州</span>；旧版是 place + 内联 svg
    const city = (block.match(/class="IKaIaq_city"[^>]*>([^<]*)</) || [])[1] ||
      (block.match(/<span class="IKaIaq_place">[\s\S]*?<\/svg>([^<]*)<\/span>/) || [])[1] || ''
    const venue = (block.match(/<span class="IKaIaq_venue">([^<]*)<\/span>/) || [])[1] || ''

    out.push(makeEvent({
      id: starts[i][1],
      title,
      start,
      end: resolveEnd(start, label),
      province: '',
      city: decodeEntities(city),
      venue: decodeEntities(venue),
      special: /超级活动/.test(block),
    }))
  }
  return out
}

/**
 * 从页面内嵌数据里抽参演嘉宾。
 * 形如：{"day":"2026-11-29","eventId":"<uuid>","id":"<uuid>","name":"egg258",…}
 * 也有不带 day 的名单形态。
 */
function attachGuests(raw, events, watchedGuests = activeWatchlist) {
  const byId = new Map(events.map((e) => [e.id, e]))
  const guestMap = new Map() // eventId -> { names:Map<fold, name>, watched:Set, days:Set }
  const keys = watchKeys(watchedGuests)

  const entryOf = (eventId) => {
    let entry = guestMap.get(eventId)
    if (!entry) {
      entry = { names: new Map(), watched: new Set(), days: new Set() }
      guestMap.set(eventId, entry)
    }
    return entry
  }

  const note = (eventId, name, day) => {
    if (!byId.has(eventId) || !name) return
    const entry = entryOf(eventId)
    const key = foldName(name)
    if (key && !entry.names.has(key)) entry.names.set(key, name)
    const watched = watchedCanonical(name, keys)
    if (watched) {
      entry.watched.add(watched)
      if (day) entry.days.add(day)
    }
  }

  // 带 day 的完整名单对象
  const withDay = /"day":"(\d{4}-\d{2}-\d{2})","eventId":"([0-9a-f-]{36})"[^{}]*?"name":"((?:[^"\\]|\\.)*)"/g
  let match
  while ((match = withDay.exec(raw))) {
    note(match[2], decodeEntities(parseJsonString(match[3])), match[1])
  }
  // 不带 day 的名单形态
  const noDay = /"eventId":"([0-9a-f-]{36})"[^{}]*?"name":"((?:[^"\\]|\\.)*)"/g
  while ((match = noDay.exec(raw))) {
    note(match[1], decodeEntities(parseJsonString(match[2])), '')
  }

  for (const event of events) {
    const entry = guestMap.get(event.id)
    // 新结构已经在 attachPayloadRoster 里填好名单了，这里只做老格式兜底
    if (event.guests && event.guests.length > 0) continue
    const names = entry ? [...entry.names.values()] : []
    const watchedNames = entry ? [...entry.watched] : []
    const watchedDays = entry ? [...entry.days].sort() : []
    event.guests = names.slice(0, MAX_GUESTS)
    event.guestCount = names.length
    event.hasWatched = watchedNames.length > 0
    event.watchedNames = watchedNames
    event.watchedDays = watchedDays
    if (event.hasWatched && event.watchedDays.length === 0 && event.start) {
      event.watchedDays = [event.start]
    }
    // 兼容旧字段（egg258 仍然在关注列表里）
    event.hasEgg258 = watchedNames.some((n) => foldName(n) === 'egg258')
    event.egg258Names = event.hasEgg258 ? ['egg258'] : []
    event.egg258Days = event.hasEgg258 ? event.watchedDays : []
  }
}

/**
 * 解析活动页：JSON 优先、HTML 卡片兜底，两边按 id 合并。
 */
export function parseEvents(html, watchedGuests = activeWatchlist) {
  const raw = normalizePage(html)
  const merged = new Map()

  for (const event of parsePayloadEvents(raw, watchedGuests)) {
    if (!merged.has(event.id)) merged.set(event.id, event)
  }
  for (const card of parseHtmlCards(raw)) {
    const known = merged.get(card.id)
    if (!known) {
      merged.set(card.id, card)
      continue
    }
    // JSON 里缺的字段（比如超级活动标记、极端情况下漏掉的场馆）用卡片补
    if (!known.title) known.title = card.title
    if (!known.start) known.start = card.start
    if (!known.end) known.end = card.end
    if (!known.city) known.city = card.city
    if (!known.venue) known.venue = card.venue
    if (card.special) known.special = true
  }

  const events = [...merged.values()]
  for (const event of events) {
    if (!event.end) event.end = event.start
    if (!event.status) event.status = statusFromDates(event.start, event.end)
  }
  attachGuests(raw, events, watchedGuests)
  return events
}

/* ───────────────────────── 博主（达人）资料 ─────────────────────────
 * 数据来源：
 * - /rankings 里 boards 是分粉丝档位的达人目录（id / 名字 / 粉丝数 / 头像）
 * - 活动页 events 的 participants 里带 id / 头像 / 粉丝数，用来补齐没上榜的嘉宾
 * - /creators/<id> 是达人词条：粉丝数、简介、抖音主页、参演日程（含参演日期与角色）
 */

/** 从 flight 数据里扫描一个 JSON 值（对象或数组），返回解析结果 */
function scanJsonValue(text, start) {
  let i = start
  const stack = []
  let inString = false
  while (i < text.length) {
    const ch = text[i]
    if (inString) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '"') {
        inString = false
        i++
        if (stack.length === 0) break
        continue
      }
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      i++
      continue
    }
    if (ch === '[' || ch === '{') {
      stack.push(ch)
      i++
      continue
    }
    if (ch === ']' || ch === '}') {
      stack.pop()
      i++
      if (stack.length === 0) break
      continue
    }
    i++
  }
  try {
    return JSON.parse(text.slice(start, i))
  } catch {
    return undefined
  }
}

/** 14462655 → 1446.3万 */
function followerText(total) {
  const n = Number(total)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n >= 1e8) return (n / 1e8).toFixed(1) + '亿'
  if (n >= 1e4) return (n / 1e4).toFixed(1) + '万'
  return String(Math.round(n))
}

/** 只接受 coserwiki 自己的图片路径，避免把站外地址塞进头像代理 */
function mediaPath(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  if (text.startsWith('/api/media-public/')) return text
  try {
    const url = new URL(text, 'https://coserwiki.com')
    if (url.hostname === 'coserwiki.com' && url.pathname.startsWith('/api/media-public/')) {
      return url.pathname + url.search
    }
  } catch { /* 不是 URL，丢掉 */ }
  return ''
}

/** 解析 /rankings 的达人目录 */
export function parseRankingCreators(html) {
  const raw = normalizePage(html)
  const at = raw.indexOf('"boards":')
  if (at < 0) return []
  const start = raw.indexOf('[', at)
  if (start < 0) return []
  const boards = scanJsonValue(raw, start)
  if (!Array.isArray(boards)) return []
  const out = []
  const seen = new Set()
  for (const board of boards) {
    if (!board || !Array.isArray(board.entries)) continue
    for (const entry of board.entries) {
      if (!entry || typeof entry.id !== 'string' || seen.has(entry.id)) continue
      const name = decodeEntities(String(entry.name || '')).trim()
      if (!name) continue
      seen.add(entry.id)
      out.push({
        id: entry.id,
        name,
        followers: Number.isFinite(Number(entry.total)) ? Number(entry.total) : null,
        followerText: followerText(entry.total),
        avatar: mediaPath(entry.avatarUrl),
        delta: Number.isFinite(Number(entry.delta)) ? Number(entry.delta) : null,
      })
    }
  }
  return out
}

/** 从活动页的 participants 数组里收嘉宾资料：名字归一化后按 id 去重 */
export function collectParticipants(html) {
  const raw = normalizePage(html)
  const out = new Map()
  const re = /"id":"([0-9a-f-]{36})","name":"((?:[^"\\]|\\.)*)","avatarUrl":"([^"]*)","avatarFallbackUrl":"[^"]*","followers":(\d+)/g
  let match
  while ((match = re.exec(raw))) {
    const name = decodeEntities(parseJsonString(match[2])).trim()
    if (!name) continue
    const key = foldName(name)
    if (!key || out.has(key)) continue
    out.set(key, {
      id: match[1],
      name,
      avatar: mediaPath(match[3]),
      followers: Number(match[4]),
      followerText: followerText(match[4]),
    })
  }
  return out
}

/** "2026 / 12.5–12.6" → { start, end } */
function rangeFromSpan(span) {
  const text = String(span || '')
  const yearMatch = text.match(/(\d{4})/)
  const year = yearMatch ? Number(yearMatch[1]) : new Date().getFullYear()
  const rest = yearMatch ? text.slice(yearMatch.index + 4) : text
  const parts = rest.match(/(\d{1,2})\s*\.\s*(\d{1,2})/g) || []
  if (!parts.length) return { start: '', end: '' }
  const first = parts[0].split('.').map(Number)
  const startMonth = first[0]
  const startDay = first[1]
  let endYear = year
  let endMonth = startMonth
  let endDay = startDay
  if (parts[1]) {
    const second = parts[1].split('.').map(Number)
    endMonth = second[0]
    endDay = second[1]
    if (endMonth < startMonth) endYear += 1
  }
  return {
    start: `${year}-${pad2(startMonth)}-${pad2(startDay)}`,
    end: `${endYear}-${pad2(endMonth)}-${pad2(endDay)}`,
  }
}

/** 解析达人词条页：名字 / 粉丝 / 简介 / 抖音 / 日程 */
export function parseCreatorPage(html, fallbackId) {
  const raw = normalizePage(html)
  const detail = {
    id: fallbackId,
    name: '',
    followerText: '',
    followerUnit: '抖音粉丝',
    followers: null,
    bio: '',
    avatar: '',
    douyin: '',
    events: [],
    source: 'coserwiki',
    fetchedAt: new Date().toISOString(),
  }

  const fans = raw.match(/"eUbM6q_fans","children":\[\["\$","strong",null,\{"children":"([^"]+)"\}\],\["\$","small",null,\{"children":"([^"]+)"\}\]/)
  if (fans) {
    detail.followerText = decodeEntities(fans[1])
    detail.followerUnit = decodeEntities(fans[2]) || '抖音粉丝'
    const total = followersFromText(detail.followerText)
    if (total) detail.followers = total
  }
  const nameMatch = raw.match(/"eUbM6q_identity","children":\[\["\$","h1",null,\{"children":"((?:[^"\\]|\\.)*)"\}\]/)
  if (nameMatch) detail.name = decodeEntities(parseJsonString(nameMatch[1])).trim()
  const bioMatch = raw.match(/"className":"bio","children":"((?:[^"\\]|\\.)*)"/)
  if (bioMatch) detail.bio = parseJsonString(bioMatch[1]).trim()
  const avatarMatch = raw.match(/"className":"eUbM6q_side"[\s\S]{0,900}?"avatar":"(\/api\/media-public\/[^"]+)"/) ||
    raw.match(/"avatar":"(\/api\/media-public\/[^"]+)"/)
  if (avatarMatch) detail.avatar = mediaPath(avatarMatch[1])
  const douyinMatch = raw.match(/"href":"(https:\/\/www\.douyin\.com\/user\/[^"]+)"/)
  if (douyinMatch) detail.douyin = douyinMatch[1]

  const events = []
  const re = /\["\$","article","([0-9a-f-]{36})",\{/g
  let match
  while ((match = re.exec(raw))) {
    const node = scanJsonValue(raw, match.index)
    if (!Array.isArray(node)) continue
    const props = node[3]
    if (!props || props.className !== 'event-experience eUbM6q_experience') continue
    const meta = props.children?.[0]?.[3]?.children || []
    const spans = []
    for (const item of meta) {
      if (!Array.isArray(item)) continue
      const kids = item[3]?.children
      if (Array.isArray(kids)) spans.push(kids.join(''))
      else if (typeof kids === 'string') spans.push(kids)
    }
    const linkNode = props.children?.[1]?.[3]?.children
    const linkProps = Array.isArray(linkNode) ? linkNode[3] : null
    const title = decodeEntities(String(linkProps?.children || '')).trim()
    if (!title) continue
    const range = rangeFromSpan(spans[0] || '')
    const city = decodeEntities(String(spans[1] || '')).trim()
    const badge = String(spans[2] || '')
    const daysText = props.children?.[2]?.[3]?.children
    const status = /结束/.test(badge)
      ? 'past'
      : /正在|进行/.test(badge)
        ? 'now'
        : /即将|未开始/.test(badge)
          ? 'future'
          : statusFromDates(range.start, range.end)
    events.push({
      id: match[1],
      title,
      start: range.start,
      end: range.end,
      city,
      venue: '',
      status,
      days: typeof daysText === 'string' ? daysText : '',
      followed: false,
      url: 'https://coserwiki.com/events/' + match[1],
    })
  }
  detail.events = sortEvents(events)
  return detail
}

/** "326.9万" → 3269000 */
function followersFromText(text) {
  const match = String(text || '').match(/([\d.]+)\s*(亿|万)?/)
  if (!match) return null
  const value = Number(match[1])
  if (!Number.isFinite(value)) return null
  if (match[2] === '亿') return Math.round(value * 1e8)
  if (match[2] === '万') return Math.round(value * 1e4)
  return Math.round(value)
}

/** 达人目录：榜单 + 活动页嘉宾，持久化在 creators.json */
function loadDirectory() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DIRECTORY_FILE, 'utf8'))
    return {
      fetchedAt: typeof parsed.fetchedAt === 'string' ? parsed.fetchedAt : '',
      creators: Array.isArray(parsed.creators) ? parsed.creators : [],
      participants: Array.isArray(parsed.participants) ? parsed.participants : [],
    }
  } catch {
    return { fetchedAt: '', creators: [], participants: [] }
  }
}

let creatorDirectory = loadDirectory()
let directoryJob = null
let directoryError = ''

function saveDirectory() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    const tmp = DIRECTORY_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(creatorDirectory), 'utf8')
    fs.renameSync(tmp, DIRECTORY_FILE)
  } catch { /* 写不了就留在内存里 */ }
}

/** 每次抓活动页顺手更新嘉宾资料，没上榜的博主也能被搜到 */
function rememberParticipants(map) {
  if (!map || map.size === 0) return
  creatorDirectory.participants = [...map.values()]
  saveDirectory()
}

async function refreshDirectory() {
  if (directoryJob) return directoryJob
  directoryJob = (async () => {
    try {
      const res = await fetch(RANKINGS_SITE, {
        headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
        signal: AbortSignal.timeout(30000),
      })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      const creators = parseRankingCreators(await res.text())
      if (creators.length === 0) throw new Error('达人榜结构可能变了：没解析到数据')
      creatorDirectory = {
        fetchedAt: new Date().toISOString(),
        creators,
        participants: creatorDirectory.participants,
      }
      directoryError = ''
      saveDirectory()
    } catch (err) {
      directoryError = err && err.message ? err.message : String(err)
    } finally {
      directoryJob = null
    }
    return creatorDirectory
  })()
  return directoryJob
}

function allCreators() {
  const map = new Map()
  for (const creator of creatorDirectory.creators) map.set(creator.id, creator)
  for (const creator of creatorDirectory.participants) {
    const known = map.get(creator.id)
    if (!known) {
      map.set(creator.id, creator)
      continue
    }
    map.set(creator.id, {
      ...known,
      avatar: known.avatar || creator.avatar,
      followers: known.followers ?? creator.followers ?? null,
      followerText: known.followerText || creator.followerText || '',
    })
  }
  return [...map.values()]
}

function avatarProxyUrl(path) {
  const media = mediaPath(path)
  return media ? '/coserwiki/avatar?path=' + encodeURIComponent(media) : ''
}

/** 搜博主：名字匹配（不区分大小写/空白），关注的排前面 */
function searchCreatorDirectory(query, limit) {
  const keys = watchKeys()
  const state = readState()
  const localCount = new Map()
  for (const event of state.events) {
    for (const name of event.guests || []) {
      const key = foldName(name)
      if (key) localCount.set(key, (localCount.get(key) || 0) + 1)
    }
  }
  const needle = foldName(query)
  let list = allCreators()
  if (needle) {
    list = list.filter((creator) => foldName(creator.name).includes(needle))
  } else {
    list = list.slice().sort((a, b) => (b.followers || 0) - (a.followers || 0)).slice(0, 60)
  }
  const prepared = list.map((creator) => {
    const folded = foldName(creator.name)
    const match = needle ? (folded === needle ? 0 : folded.startsWith(needle) ? 1 : 2) : 9
    return {
      id: creator.id,
      name: creator.name,
      followers: creator.followers ?? null,
      followerText: creator.followerText || followerText(creator.followers),
      avatar: avatarProxyUrl(creator.avatar),
      watched: !!keys.get(folded),
      localEvents: localCount.get(folded) || 0,
      match,
    }
  })
  prepared.sort((a, b) => {
    if (a.match !== b.match) return a.match - b.match
    if (a.watched !== b.watched) return a.watched ? -1 : 1
    return (b.followers || 0) - (a.followers || 0) || a.name.localeCompare(b.name, 'zh-CN')
  })
  return prepared.slice(0, limit)
}

/** 达人词条缓存：6 小时；最多留 120 条 */
function loadCreatorCache() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CREATOR_CACHE_FILE, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

let creatorDetails = loadCreatorCache()
const creatorJobs = new Map()

function saveCreatorCache() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    const entries = Object.entries(creatorDetails)
    if (entries.length > MAX_CREATOR_DETAILS) {
      entries.sort((a, b) => Date.parse(b[1]?.at || 0) - Date.parse(a[1]?.at || 0))
      creatorDetails = Object.fromEntries(entries.slice(0, MAX_CREATOR_DETAILS))
    }
    const tmp = CREATOR_CACHE_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(creatorDetails), 'utf8')
    fs.renameSync(tmp, CREATOR_CACHE_FILE)
  } catch { /* 缓存写不了不影响功能 */ }
}

/** 把词条日程和本地活动数据合起来：场馆、精确日期、关注状态都补上 */
function enrichCreatorDetail(detail) {
  const state = readState()
  const byId = new Map(state.events.map((event) => [event.id, event]))
  const keys = watchKeys()
  const nameKey = foldName(detail.name)
  const listed = new Set()
  const events = []

  for (const item of detail.events || []) {
    const local = byId.get(item.id)
    listed.add(item.id)
    const start = item.start || (local && local.start) || ''
    const end = item.end || (local && local.end) || start
    events.push({
      ...item,
      start,
      end,
      title: item.title || (local && local.title) || '',
      city: item.city || (local && local.city) || '',
      venue: (local && local.venue) || item.venue || '',
      status: item.status || statusFromDates(start, end),
      followed: !!(state.followed && state.followed[item.id]),
      watched: !!(local && local.hasWatched),
      daysLeft: Number.isFinite(daysUntil(start)) ? daysUntil(start) : null,
    })
  }

  // 本地还有、词条日程没列出的近期活动补进来
  if (nameKey) {
    for (const local of state.events) {
      if (listed.has(local.id) || local.status === 'past') continue
      const hit = (local.guests || []).some((name) => foldName(name) === nameKey)
      if (!hit) continue
      events.push({
        id: local.id,
        title: local.title,
        start: local.start,
        end: local.end,
        city: local.city,
        venue: local.venue,
        status: local.status,
        days: '',
        followed: !!(state.followed && state.followed[local.id]),
        watched: true,
        daysLeft: Number.isFinite(daysUntil(local.start)) ? daysUntil(local.start) : null,
        url: local.url,
      })
    }
  }

  return {
    ...detail,
    events: sortEvents(events),
    watched: !!(nameKey && watchedCanonical(detail.name, keys)),
    avatarUrl: avatarProxyUrl(detail.avatar),
    url: 'https://coserwiki.com/creators/' + detail.id,
    followedCount: events.filter((event) => event.followed).length,
  }
}

async function getCreatorDetail(id) {
  const cached = creatorDetails[id]
  if (cached && Date.now() - Date.parse(cached.at || '') < CREATOR_TTL) {
    return enrichCreatorDetail(cached.detail)
  }
  if (creatorJobs.has(id)) return creatorJobs.get(id)
  const job = (async () => {
    try {
      const res = await fetch(CREATOR_SITE + encodeURIComponent(id), {
        headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
        signal: AbortSignal.timeout(30000),
      })
      if (res.status === 404) {
        const error = new Error('这位博主还没有 coserwiki 词条')
        error.status = 404
        throw error
      }
      if (!res.ok) throw new Error('HTTP ' + res.status)
      const detail = parseCreatorPage(await res.text(), id)
      if (!detail.name && detail.events.length === 0) throw new Error('词条页没解析出内容')
      if (!detail.name) {
        const known = allCreators().find((creator) => creator.id === id)
        if (known) detail.name = known.name
      }
      creatorDetails[id] = { at: new Date().toISOString(), detail }
      saveCreatorCache()
      return enrichCreatorDetail(detail)
    } finally {
      creatorJobs.delete(id)
    }
  })()
  creatorJobs.set(id, job)
  return job
}

/** 词条抓不到时，用本地活动缓存给个按名字的兜底日程 */
function localCreatorFallback(name) {
  const key = foldName(name)
  const state = readState()
  const events = state.events.filter((event) => key && (event.guests || []).some((guest) => foldName(guest) === key))
  return {
    name,
    watched: !!watchedCanonical(name),
    source: 'local',
    events: events.map((event) => ({
      id: event.id,
      title: event.title,
      start: event.start,
      end: event.end,
      city: event.city,
      venue: event.venue,
      status: event.status,
      days: '',
      followed: !!(state.followed && state.followed[event.id]),
      watched: event.hasWatched,
      daysLeft: Number.isFinite(daysUntil(event.start)) ? daysUntil(event.start) : null,
      url: event.url,
    })),
  }
}

/** 头像代理：站外图片可能被页面 CSP 拦掉，这里统一走本地接口 */
const avatarCache = new Map()

async function serveAvatar(res, url) {
  const raw = url.searchParams.get('path') || ''
  const media = mediaPath(raw)
  if (!media) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('bad path')
    return
  }
  const hit = avatarCache.get(media)
  if (hit && Date.now() - hit.at < 24 * 60 * 60 * 1000) {
    res.writeHead(200, {
      'content-type': hit.type,
      'content-length': hit.buf.length,
      'cache-control': 'public, max-age=86400',
    })
    res.end(hit.buf)
    return
  }
  try {
    const upstream = await fetch('https://coserwiki.com' + media, {
      headers: { 'user-agent': UA, accept: 'image/*' },
      signal: AbortSignal.timeout(15000),
    })
    if (!upstream.ok) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    const buf = Buffer.from(await upstream.arrayBuffer())
    const type = upstream.headers.get('content-type') || 'image/jpeg'
    if (buf.length === 0) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('empty')
      return
    }
    avatarCache.set(media, { buf, type, at: Date.now() })
    while (avatarCache.size > MAX_AVATAR_CACHE) {
      const oldest = avatarCache.keys().next().value
      avatarCache.delete(oldest)
    }
    res.writeHead(200, {
      'content-type': type,
      'content-length': buf.length,
      'cache-control': 'public, max-age=86400',
    })
    res.end(buf)
  } catch {
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('upstream error')
  }
}

async function fetchEvents(watchedGuests = activeWatchlist) {
  const res = await fetch(SITE, {
    headers: {
      'user-agent': UA,
      accept: 'text/html,application/xhtml+xml',
    },
    signal: AbortSignal.timeout(30000),
  })
  if (!res.ok) throw new Error('HTTP ' + res.status)
  const html = await res.text()
  const events = parseEvents(html, watchedGuests)
  if (events.length === 0) throw new Error('页面结构可能又变了：没解析到任何活动')
  // 顺手更新达人资料，没上榜的嘉宾也能搜到
  rememberParticipants(collectParticipants(html))
  return events
}

function sortEvents(events) {
  const rank = { now: 0, future: 1, past: 2 }
  return events.slice().sort((a, b) => {
    const ra = rank[a.status] ?? 1
    const rb = rank[b.status] ?? 1
    if (ra !== rb) return ra - rb
    if (ra === 2) return String(b.start).localeCompare(String(a.start))
    return String(a.start).localeCompare(String(b.start))
  })
}

function startOfToday() {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** 距活动开始还有几天（按本地日历日；0 = 今天开始，负数 = 已开始） */
export function daysUntil(start) {
  const time = Date.parse(String(start || '') + 'T00:00:00')
  if (!Number.isFinite(time)) return NaN
  return Math.round((time - startOfToday()) / DAY_MS)
}

/**
 * 计算关注嘉宾参演活动、已关注活动的待提醒项。
 * - 提醒节点来自设置（默认 30 天、7 天，可在设置里增删）
 * - 每场活动同一时间只提醒“最近的一个还没提醒过的节点”：
 *   差 3 天而节点是 30/7，就按 7 天提醒，不再补 30 天
 * - 同一活动同一节点只提醒一次，由 ack 记录
 * - 站方会把同一场多地活动拆成多条记录（同名同开始日期），这里合并成一条提醒：
 *   关注再多嘉宾也只弹一次，确认一次就整组都算提醒过
 */
export function pendingReminders(state) {
  const nodes = activeReminderDays.slice().sort((a, b) => b - a)
  const groups = new Map()
  const seen = new Set()
  for (const event of Array.isArray(state.events) ? state.events : []) {
    if (!event || !event.id || seen.has(event.id)) continue
    seen.add(event.id)
    const key = activityKey(event) || 'id:' + event.id
    let group = groups.get(key)
    if (!group) {
      group = { key, events: [], matched: [], followed: false }
      groups.set(key, group)
    }
    group.events.push(event)
  }

  const pending = []
  for (const group of groups.values()) {
    const first = group.events[0]
    const days = daysUntil(first.start)
    if (!Number.isFinite(days) || days < 0) continue
    // 取“还够得着”的节点里最小的那个
    const reachable = nodes.filter((node) => days <= node)
    if (reachable.length === 0) continue
    const threshold = reachable[reachable.length - 1]
    const followed = group.events.some((event) => !!(state.followed && state.followed[event.id]))
    const matched = group.events.filter((event) => event.hasWatched || !!(state.followed && state.followed[event.id]))
    if (matched.length === 0) continue
    // 只要同组里有一条记录已经确认过这个节点，整场活动就不再重复提醒
    if (group.events.some((event) => hasMilestoneMark(state.reminded?.[event.id] || {}, threshold))) continue
    const event = matched.slice().sort((a, b) => String(a.id).localeCompare(String(b.id)))[0]
    pending.push({
      event,
      eventIds: group.events.map((item) => item.id),
      events: group.events,
      activityKey: group.key,
      key: group.key + '|' + milestoneKey(threshold),
      milestone: milestoneKey(threshold),
      threshold,
      daysLeft: days,
      followed,
    })
  }
  pending.sort((a, b) => a.daysLeft - b.daysLeft || String(a.event.start).localeCompare(String(b.event.start)))
  return pending
}

function reminderView({ event, events, eventIds, key, milestone, threshold, daysLeft, followed }) {
  const members = Array.isArray(events) && events.length > 0 ? events : [event]
  const watchedNames = uniqueValues(members.flatMap((item) => Array.isArray(item.watchedNames) ? item.watchedNames : []))
  const watchedDays = uniqueValues(members.flatMap((item) => Array.isArray(item.watchedDays) ? item.watchedDays : [])).sort()
  const cities = uniqueValues(members.map((item) => item.city), (city) => foldName(city).replace(/市$/, ''))
  const venues = uniqueValues(members.map((item) => item.venue))
  const egg258Names = uniqueValues(members.flatMap((item) => Array.isArray(item.egg258Names) ? item.egg258Names : []))
  const egg258Days = uniqueValues(members.flatMap((item) => Array.isArray(item.egg258Days) ? item.egg258Days : [])).sort()
  const end = members.map((item) => item.end || item.start || '').filter(Boolean).sort().pop() || event.end
  const places = []
  const seenPlaces = new Set()
  for (const item of members) {
    const city = String(item.city || '').trim()
    const venue = String(item.venue || '').trim()
    if (!city && !venue) continue
    const placeKey = foldName(city).replace(/市$/, '') + '|' + foldName(venue)
    if (seenPlaces.has(placeKey)) continue
    seenPlaces.add(placeKey)
    places.push({ city, venue })
  }
  return {
    key,
    eventId: event.id,
    eventIds: Array.isArray(eventIds) && eventIds.length > 0 ? eventIds : [event.id],
    count: members.length,
    milestone,
    threshold,
    daysLeft,
    followed: !!followed,
    title: event.title,
    start: event.start,
    end,
    province: event.province,
    city: event.city,
    cities,
    places,
    venue: event.venue,
    venues,
    url: event.url,
    watchedNames,
    watchedDays,
    egg258Days,
    egg258Names,
  }
}

function shape(state) {
  const pending = pendingReminders(state)
  return {
    updatedAt: state.updatedAt,
    lastAttemptAt: state.lastAttemptAt,
    lastError: state.lastError,
    watchedGuests: activeWatchlist,
    reminderDays: activeReminderDays.slice(),
    newCount: state.newIds.length,
    newIds: state.newIds,
    reminderCount: pending.length,
    reminders: pending.map(reminderView),
    followedCount: Object.keys(state.followed || {}).length,
    events: sortEvents(state.events).map((e) => {
      const days = daysUntil(e.start)
      return {
        ...e,
        isNew: state.newIds.includes(e.id),
        followed: !!(state.followed && state.followed[e.id]),
        daysLeft: Number.isFinite(days) ? days : null,
      }
    }),
  }
}

async function refresh(force) {
  const state = readState()
  const now = Date.now()
  const last = Date.parse(state.lastAttemptAt || state.updatedAt || '') || 0
  // 失败后别等满 30 分钟，5 分钟后就可以再试
  const ttl = state.lastError ? RETRY_MS : INTERVAL_MS
  if (!force && last && now - last < ttl) return state
  try {
    const events = await fetchEvents()
    const seen = state.seen && typeof state.seen === 'object' ? state.seen : {}
    const firstRun = !state.initialized
    const fresh = []
    for (const e of events) {
      if (!seen[e.id]) {
        seen[e.id] = now
        if (!firstRun) fresh.push(e.id)
      }
    }
    const iso = new Date(now).toISOString()
    const next = {
      schema: STATE_SCHEMA,
      seen: capMap(seen, STATE_CAPS.seen),
      events,
      newIds: [...new Set(fresh)],
      reminded: capMap(state.reminded && typeof state.reminded === 'object' ? state.reminded : {}, STATE_CAPS.reminded),
      followed: {},
      initialized: true,
      updatedAt: iso,
      lastAttemptAt: iso,
      lastError: '',
    }
    // 抓取期间可能刚点过关注：以抓取结束时的磁盘状态为准，顺手清掉已经不在列表里的活动
    const latest = readState()
    const liveIds = new Set(events.map((event) => event.id))
    const followed = {}
    const latestFollowed = latest.followed && typeof latest.followed === 'object' ? latest.followed : {}
    for (const [id, at] of Object.entries(latestFollowed)) {
      if (liveIds.has(id)) followed[id] = at
    }
    next.followed = capMap(followed, MAX_FOLLOWED)
    writeState(next)
    return next
  } catch (err) {
    state.lastError = err && err.message ? err.message : String(err)
    state.lastAttemptAt = new Date(now).toISOString()
    writeState(state)
    return state
  }
}

async function readJsonBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (!chunks.length) return null
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

/** iCalendar 文本转义 */
function icsText(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n')
}

/** 生成 .ics：关注嘉宾参演的活动（scope=all 时导出全部未来活动） */
export function buildCalendar(state, scope) {
  const watchedOnly = scope !== 'all'
  const followed = state.followed && typeof state.followed === 'object' ? state.followed : {}
  const list = sortEvents(state.events).filter((event) => {
    if (!event.start) return false
    if (watchedOnly && !event.hasWatched && !followed[event.id]) return false
    return event.status === 'now' || event.status === 'future'
  })
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//DSH//dsh-coserwiki-reminder//CN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:CoserWiki 漫展活动',
    'X-WR-TIMEZONE:Asia/Shanghai',
  ]
  for (const event of list) {
    const endDate = event.end || event.start
    const endExclusive = new Date(Date.parse(endDate + 'T00:00:00') + DAY_MS)
    const endKey = `${endExclusive.getFullYear()}-${pad2(endExclusive.getMonth() + 1)}-${pad2(endExclusive.getDate())}`.replace(/-/g, '')
    const who = event.watchedNames.length
      ? `关注嘉宾：${event.watchedNames.join('、')}`
      : followed[event.id]
        ? '已关注活动'
        : ''
    const days = event.watchedDays.length ? `参演日期：${event.watchedDays.join('、')}` : ''
    const where = [event.city, event.venue].filter(Boolean).join(' · ')
    const desc = [who, days, where ? `场馆：${where}` : '', event.url]
      .filter(Boolean)
      .map(icsText)
      .join('\\n')
    lines.push(
      'BEGIN:VEVENT',
      `UID:${event.id}@coserwiki`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${event.start.replace(/-/g, '')}`,
      `DTEND;VALUE=DATE:${endKey}`,
      `SUMMARY:${icsText(event.title)}`,
      `LOCATION:${icsText(where)}`,
      'DESCRIPTION:' + desc,
      'URL:' + event.url,
      'END:VEVENT',
    )
  }
  lines.push('END:VCALENDAR')
  return lines.map(foldIcsLine).join('\r\n') + '\r\n'
}

/** iCalendar 按 75 字节折行 */
function foldIcsLine(line) {
  if (Buffer.byteLength(line, 'utf8') <= 74) return line
  const out = []
  let current = ''
  let bytes = 0
  for (const char of line) {
    const size = Buffer.byteLength(char, 'utf8')
    if (bytes + size > 73) {
      out.push(current)
      current = ' ' + char
      bytes = size + 1
    } else {
      current += char
      bytes += size
    }
  }
  out.push(current)
  return out.join('\r\n')
}

export function apply(ctx) {
  // 后台定时抓取
  ctx.effect(() => {
    let stopped = false
    const tick = () => { if (!stopped) refresh(false).catch(() => {}) }
    tick()
    const timer = setInterval(tick, INTERVAL_MS)
    if (typeof timer.unref === 'function') timer.unref()
    return () => { stopped = true; clearInterval(timer) }
  }, 'coserwiki-reminder.poll')

  ctx.inject(['webServer'], (sub) => {
    sub.effect(() => sub.webServer.register({
      kind: 'prefix',
      path: '/coserwiki',
      handler: async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://local')
        const send = (code, obj) => {
          const body = JSON.stringify(obj)
          res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(body)
        }
        try {
          if (url.pathname === '/coserwiki/data' && req.method === 'GET') {
            return send(200, shape(readState()))
          }
          if (url.pathname === '/coserwiki/reminders' && req.method === 'GET') {
            const state = readState()
            const pending = pendingReminders(state).map(reminderView)
            return send(200, { reminders: pending, pendingCount: pending.length })
          }
          if (url.pathname === '/coserwiki/reminders/ack' && req.method === 'POST') {
            const body = await readJsonBody(req)
            const eventId = String((body && body.eventId) || '')
            const days = parseMilestone(body && body.milestone)
            if (!eventId || days === null) return send(400, { error: 'eventId and milestone are required' })
            const state = readState()
            const now = Date.now()
            const supplied = Array.isArray(body && body.eventIds)
              ? body.eventIds.map((id) => String(id || '').trim()).filter((id) => id && id.length <= 128).slice(0, 100)
              : []
            const ids = new Set([eventId, ...supplied])
            // 给到的任一 eventId 若还在当前列表里，把它所在的整组活动一起标记
            for (const id of [eventId, ...supplied]) {
              const target = state.events.find((event) => event.id === id)
              const activity = target ? activityKey(target) : ''
              if (!activity) continue
              for (const event of state.events) {
                if (activityKey(event) === activity) ids.add(event.id)
              }
            }
            for (const id of ids) {
              const marks = state.reminded[id] && typeof state.reminded[id] === 'object'
                ? state.reminded[id]
                : {}
              marks[milestoneKey(days)] = now
              state.reminded[id] = marks
            }
            writeState(state)
            return send(200, shape(state))
          }
          if (url.pathname === '/coserwiki/settings' && req.method === 'GET') {
            return send(200, {
              watchedGuests: activeWatchlist,
              reminderDays: activeReminderDays.slice(),
              defaults: DEFAULT_WATCHED_GUESTS,
              defaultReminderDays: DEFAULT_REMINDER_DAYS.slice(),
            })
          }
          if (url.pathname === '/coserwiki/settings' && req.method === 'POST') {
            const body = await readJsonBody(req)
            const next = normalizeWatchlist(body && body.watchedGuests)
            if (next.length === 0) return send(400, { error: '至少保留一位嘉宾' })
            const nextDays = normalizeReminderDays(body && body.reminderDays)
            if (!saveSettings(next, nextDays)) return send(500, { error: '保存设置失败' })
            activeWatchlist = next
            activeReminderDays = nextDays
            const state = await refresh(true)
            return send(200, {
              watchedGuests: activeWatchlist,
              reminderDays: activeReminderDays.slice(),
              defaults: DEFAULT_WATCHED_GUESTS,
              defaultReminderDays: DEFAULT_REMINDER_DAYS.slice(),
              ...shape(state),
            })
          }
          if (url.pathname === '/coserwiki/refresh' && req.method === 'POST') {
            const next = await refresh(true)
            return send(200, shape(next))
          }
          if (url.pathname === '/coserwiki/read' && req.method === 'POST') {
            const state = readState()
            state.newIds = []
            writeState(state)
            return send(200, shape(state))
          }
          if (url.pathname === '/coserwiki/creators' && req.method === 'GET') {
            const q = url.searchParams.get('q') || ''
            const limit = Math.max(1, Math.min(40, Number(url.searchParams.get('limit')) || 20))
            const stale = !creatorDirectory.fetchedAt ||
              Date.now() - Date.parse(creatorDirectory.fetchedAt) > DIRECTORY_TTL
            if (creatorDirectory.creators.length === 0) await refreshDirectory()
            else if (stale && !directoryJob) void refreshDirectory()
            return send(200, {
              creators: searchCreatorDirectory(q, limit),
              total: allCreators().length,
              updatedAt: creatorDirectory.fetchedAt || '',
              error: directoryError,
            })
          }
          if (url.pathname === '/coserwiki/creator' && req.method === 'GET') {
            const id = String(url.searchParams.get('id') || '').trim()
            const name = String(url.searchParams.get('name') || '').trim()
            let targetId = /^[0-9a-f-]{36}$/i.test(id) ? id : ''
            if (!targetId && name) {
              const known = allCreators().find((creator) => foldName(creator.name) === foldName(name))
              targetId = known ? known.id : ''
            }
            if (!targetId) {
              return send(404, { error: '没找到这位博主的词条', name, fallback: localCreatorFallback(name) })
            }
            try {
              return send(200, await getCreatorDetail(targetId))
            } catch (err) {
              const status = err && err.status === 404 ? 404 : 502
              const known = allCreators().find((creator) => creator.id === targetId)
              const fallbackName = name || (known && known.name) || (creatorDetails[targetId]?.detail?.name || '')
              return send(status, {
                error: err && err.message ? err.message : String(err),
                id: targetId,
                name: fallbackName,
                fallback: localCreatorFallback(fallbackName),
              })
            }
          }
          if (url.pathname === '/coserwiki/follow' && req.method === 'POST') {
            const body = await readJsonBody(req)
            const eventId = String((body && body.eventId) || '').trim()
            if (!/^[0-9a-f-]{36}$/i.test(eventId)) return send(400, { error: 'eventId 不合法' })
            const follow = !(body && body.follow === false)
            const state = readState()
            if (follow && !state.events.some((event) => event.id === eventId)) {
              return send(404, { error: '这场活动不在当前列表里' })
            }
            const followed = state.followed && typeof state.followed === 'object' ? state.followed : {}
            if (follow) followed[eventId] = Date.now()
            else delete followed[eventId]
            state.followed = capMap(followed, MAX_FOLLOWED)
            writeState(state)
            return send(200, { eventId, followed: follow, followedCount: Object.keys(state.followed).length })
          }
          if (url.pathname === '/coserwiki/watch' && req.method === 'POST') {
            const body = await readJsonBody(req)
            const name = String((body && body.name) || '').trim().slice(0, 40)
            if (!name) return send(400, { error: '缺少博主名字' })
            const watch = !(body && body.watch === false)
            const key = foldName(name)
            let next = activeWatchlist.slice()
            if (watch) {
              if (!next.some((item) => foldName(item) === key)) next.push(name)
            } else {
              next = next.filter((item) => foldName(item) !== key)
            }
            next = normalizeWatchlist(next)
            if (next.length === 0) return send(400, { error: '至少保留一位关注嘉宾' })
            if (!saveSettings(next, activeReminderDays)) return send(500, { error: '保存设置失败' })
            activeWatchlist = next
            const state = await refresh(true)
            return send(200, { watchedGuests: activeWatchlist, ...shape(state) })
          }
          if (url.pathname === '/coserwiki/followed' && req.method === 'GET') {
            const state = readState()
            const followed = state.followed && typeof state.followed === 'object' ? state.followed : {}
            const events = state.events.filter((event) => followed[event.id]).map((event) => ({
              id: event.id,
              title: event.title,
              start: event.start,
              end: event.end,
              city: event.city,
              venue: event.venue,
              status: event.status,
              url: event.url,
              daysLeft: Number.isFinite(daysUntil(event.start)) ? daysUntil(event.start) : null,
            }))
            return send(200, { count: Object.keys(followed).length, events: sortEvents(events) })
          }
          if (url.pathname === '/coserwiki/avatar' && req.method === 'GET') {
            return await serveAvatar(res, url)
          }
          if (url.pathname === '/coserwiki/calendar.ics' && req.method === 'GET') {
            const state = readState()
            const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'watch'
            const body = buildCalendar(state, scope)
            res.writeHead(200, {
              'content-type': 'text/calendar; charset=utf-8',
              'content-disposition': 'attachment; filename="coserwiki-events.ics"',
              'cache-control': 'no-store',
            })
            res.end(body)
            return undefined
          }
          return send(404, { error: 'not found' })
        } catch (err) {
          return send(500, { error: err && err.message ? err.message : String(err) })
        }
      },
    }))
  })
}
