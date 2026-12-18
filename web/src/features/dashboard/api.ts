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

import type {
  FlowQuotaDataItem,
  GroupChannelUsageData,
  QuotaDataItem,
  TokenUsageStats,
  UptimeGroupResult,
  UserStatFilterOptions,
} from './types'

// ============================================================================
// Dashboard APIs
// ============================================================================

// ----------------------------------------------------------------------------
// Quota & Usage Data
// ----------------------------------------------------------------------------

// Get user quota data within a time range
// Admin users get all users' data by default.
export async function getUserQuotaDates(
  params: {
    start_timestamp: number
    end_timestamp: number
    default_time?: string
    username?: string
  },
  isAdmin = false
) {
  const endpoint = isAdmin ? '/api/data' : '/api/data/self'
  const res = await api.get<{ success: boolean; data: QuotaDataItem[] }>(
    endpoint,
    { params }
  )
  return res.data
}

// Token usage stats aggregated from logs, with cache-inclusive totals
export async function getTokenUsageStats(
  params: {
    start_timestamp: number
    end_timestamp: number
    username?: string
  },
  isAdmin = false
) {
  const endpoint = isAdmin ? '/api/data/token-stats' : '/api/data/token-stats/self'
  const res = await api.get<{
    success: boolean
    data?: TokenUsageStats
    message?: string
  }>(endpoint, { params })
  return res.data
}

// ----------------------------------------------------------------------------
// System Monitoring
// ----------------------------------------------------------------------------

export async function getUserQuotaDataByUsers(params: {
  start_timestamp: number
  end_timestamp: number
  model_name?: string
  use_group?: string
}) {
  const res = await api.get<{ success: boolean; data: QuotaDataItem[] }>(
    '/api/data/users',
    { params }
  )
  return res.data
}

// 用户统计筛选的可选项：时间范围内出现过的模型与分组
export async function getUserStatFilterOptions(params: {
  start_timestamp: number
  end_timestamp: number
}) {
  const res = await api.get<{
    success: boolean
    data?: UserStatFilterOptions
    message?: string
  }>('/api/data/users/filter-options', { params })
  return res.data
}

export async function getFlowQuotaDates(
  params: {
    start_timestamp: number
    end_timestamp: number
    default_time?: string
    username?: string
  },
  isAdmin = false
) {
  const endpoint = isAdmin ? '/api/data/flow' : '/api/data/flow/self'
  const res = await api.get<{
    success: boolean
    data?: FlowQuotaDataItem[]
    message?: string
  }>(endpoint, { params })
  return res.data
}

// Get uptime monitoring status for all services
export async function getUptimeStatus() {
  const res = await api.get<{ success: boolean; data: UptimeGroupResult[] }>(
    '/api/uptime/status'
  )
  return res.data
}

// ----------------------------------------------------------------------------
// Group Channel Quota（用户概览的分组渠道套餐额度面板）
// ----------------------------------------------------------------------------

// Get quota usage of the current user's group channels (desensitized).
// `visible=false` means the admin has not enabled the panel for this group.
export async function getGroupChannelUsage() {
  const res = await api.get<{
    success: boolean
    data?: GroupChannelUsageData
    message?: string
  }>('/api/user/self/channel-usage')
  return res.data
}
