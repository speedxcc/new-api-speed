/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/

import { api } from '@/lib/api'

export type Policy = {
  tiered?: boolean
  temporaryAt?: number
  minutes?: number
  version: number
  enabled: boolean
  hours: number
  threshold: number
  groups: string[]
  phrases: string[]
  users: number[]
}
export type EventRow = {
  trace: string
  source: string
  status: string
  time: number
  model: string
  front: string | null
  uid: number | null
  token: number | null
  channel: number | null
}
export type Decision = {
  minutes?: number
  note?: string
  action: 'ban' | 'dismiss' | 'release'
  uid: number
  trace: string
}
export type Report = {
  policy: Policy & {
    history?: Array<{
      version: number
      actor: number
      time: number
      edited: string[]
      tiered?: boolean
      temporaryAt?: number
      minutes?: number
      enabled: boolean
      hours: number
      threshold: number
    }>
  }
  guardEnabled?: boolean
  guardVersion: number
  now: number
  heartbeat: number
  targets: Array<{
    uid: number
    name: string
    strikes: number
    trace?: string
    warning?: boolean
    carry?: number
  }>
  holds: Array<{
    uid: number
    stage: string
    trace: string
    channel?: number
    started?: number
    expires?: number
    manual?: number
    note?: string
    source?: string
    front?: string
    model?: string
  }>
  stats: { total: number; guard: number; users: number }
  events: EventRow[]
  keywordChanges?: Array<{
    id: number
    actor: number
    time: number
    previous: number
    total: number
    result: string
  }>
  actions: Array<{
    id: number
    uid: number | null
    minutes?: number
    note?: string
    automatic?: number
    kind: string
    time: number
    trace: string | null
    result: string
    actor: number | null
  }>
  channels: number[]
}
type Result<T> = { success: boolean; code?: string; data: T }
export const riskKey = ['risk-center'] as const
export async function report(): Promise<Report> {
  const { data } = await api.get<Result<Report>>('/api/risk-center/report')
  if (!data.success || !data.data) throw new Error('unavailable')
  return data.data
}
export type Keywords = {
  words: string[]
  revision: string
  enabled: boolean
  autoBan: boolean
  mode: 'keyword_only' | 'keyword_and_api' | 'api_only'
  allGroups: boolean
}
export async function getKeywords(): Promise<Keywords> {
  const { data } = await api.get<Result<Keywords>>('/api/risk-center/keywords')
  if (!data.success || !data.data) throw new Error('unavailable')
  return data.data
}
export async function change<T>(
  op: 'config' | 'preview' | 'action' | 'keywords',
  body: unknown,
  proof?: string
): Promise<T> {
  const { data } = await api.request<Result<T>>({
    url: `/api/risk-center/${op}`,
    method: op === 'config' || op === 'keywords' ? 'PUT' : 'POST',
    data: body,
    headers: {
      'X-Risk-Request': '1',
      ...(proof ? { 'X-Security-Proof': proof } : {}),
    },
    singleUseAuthorization: !!proof,
  })
  if (!data.success) throw new Error(data.code || 'unavailable')
  return data.data
}
export function draft(p: Policy): Policy {
  const { version, enabled, hours, threshold, groups, phrases, users } = p
  return {
    version,
    enabled,
    hours,
    threshold,
    groups,
    phrases,
    users,
    tiered: p.tiered ?? false,
    temporaryAt: p.temporaryAt ?? 2,
    minutes: p.minutes ?? 1440,
  }
}
export function valid(p: Policy) {
  const { temporaryAt = 2, minutes = 1440 } = p
  const words = p.phrases.map((s) =>
    s
      .normalize('NFKC')
      .toLowerCase()
      .replaceAll(/[\p{Cf}\p{Z}\s]/gu, '')
  )
  return (
    Number.isInteger(temporaryAt) &&
    temporaryAt >= 2 &&
    temporaryAt <= 99 &&
    (!p.tiered || temporaryAt < p.threshold) &&
    Number.isInteger(minutes) &&
    minutes >= 1 &&
    minutes <= 525600 &&
    Number.isInteger(p.threshold) &&
    p.threshold >= 2 &&
    p.threshold <= 100 &&
    Number.isInteger(p.hours) &&
    p.hours >= 1 &&
    p.hours <= 168 &&
    (!p.enabled || p.users.length > 0) &&
    words.length <= 100 &&
    new Set(words).size === words.length &&
    words.every((s, i) => s.length >= 2 && p.phrases[i].length <= 100)
  )
}

export function parseKeywords(text: string) {
  const words = text
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean)
  const seen = new Set<string>()
  const invalid = words.some((w) => {
    const lower = w.toLowerCase()
    if (
      seen.has(lower) ||
      [...w].length > 200 ||
      w.includes('\0') ||
      w.includes('\r')
    ) {
      return true
    }
    seen.add(lower)
    return false
  })
  return { words, invalid: invalid || words.length > 10000 }
}
