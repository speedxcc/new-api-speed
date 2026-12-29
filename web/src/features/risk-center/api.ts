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
  users: number[]
  scope?: 'all' | 'selected'
  exemptUsers?: number[]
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
  now: number
  heartbeat: number
  targets: Array<{
    uid: number
    selectable?: boolean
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
  stats: { total: number; users: number }
  events: EventRow[]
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
export async function change<T>(
  op: 'config' | 'action',
  body: unknown,
  proof?: string
): Promise<T> {
  const { data } = await api.request<Result<T>>({
    url: `/api/risk-center/${op}`,
    method: op === 'config' ? 'PUT' : 'POST',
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
  const { version, enabled, hours, threshold, users } = p
  return {
    version,
    enabled,
    hours,
    threshold,
    users,
    scope: p.scope ?? (users.length ? 'selected' : 'all'),
    exemptUsers: p.exemptUsers ?? [],
    tiered: p.tiered ?? false,
    temporaryAt: p.temporaryAt ?? 2,
    minutes: p.minutes ?? 1440,
  }
}
export function inScope(p: Policy, uid: number) {
  return (
    !p.exemptUsers?.includes(uid) &&
    (p.scope === 'all' || p.users.includes(uid))
  )
}

export function valid(p: Policy) {
  const exempt = p.exemptUsers ?? []
  const { temporaryAt = 2, minutes = 1440 } = p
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
    exempt.length <= 500 &&
    new Set(exempt).size === exempt.length &&
    exempt.every((uid) => Number.isSafeInteger(uid) && uid > 0) &&
    (!p.enabled || p.scope === 'all' || p.users.length > 0)
  )
}
