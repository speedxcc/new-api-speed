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
import { Gauge } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'

import { StatusBadge } from '@/components/status-badge'
import { IconBadge } from '@/components/ui/icon-badge'
import { Progress } from '@/components/ui/progress'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { getGroupChannelUsage } from '@/features/dashboard/api'
import type { GroupChannelUsageItem } from '@/features/dashboard/types'
import { CHANNEL_STATUS_CONFIG } from '@/features/channels/constants'
import { formatTimestampToDate } from '@/lib/format'
import {
  formatUsageCountdown,
  formatUsagePercent,
  getUsageVariant,
} from '@/features/channels/lib/channel-utils'
import type { ZhipuUsageWindow } from '@/features/channels/types'
import type { GroupChannelUsageGroup } from '@/features/dashboard/types'

import { PanelWrapper } from '../ui/panel-wrapper'

// 用户概览的分组渠道套餐额度面板：展示用户可见各分组（用户自身分组 + 订阅
// 套餐绑定的分组）下所有套餐渠道的已用/剩余额度与恢复时间（渠道名脱敏），
// 每个分组一张卡。管理员未对某分组开启时该分组不渲染。
export function QuotaUsagePanel() {
  const { t } = useTranslation()

  const usageQuery = useQuery({
    queryKey: ['dashboard', 'overview', 'channel-usage'],
    queryFn: getGroupChannelUsage,
    staleTime: 60 * 1000,
    retry: 1,
  })

  const data = usageQuery.data?.data
  if (!data?.visible) {
    return null
  }
  // 优先用按分组卡片（用户分组 + 订阅绑定的分组），旧结构回退单分组
  const groups: GroupChannelUsageGroup[] = data.groups?.length
    ? data.groups
    : [{ group: data.group, channels: data.channels }]
  if (!groups.some((g) => g.channels?.length)) {
    return null
  }
  const showGroupTitle = groups.length > 1

  return (
    <PanelWrapper
      title={
        <span className='flex items-center gap-2'>
          <IconBadge tone='info' size='sm'>
            <Gauge />
          </IconBadge>
          {t('Plan quota status')}
        </span>
      }
      description={t(
        'Usage and recovery time of channels serving your group'
      )}
      loading={usageQuery.isLoading}
    >
      <div className='grid gap-4'>
        {groups.map((group) => (
          <GroupUsageSection
            key={group.group}
            group={group}
            showTitle={showGroupTitle}
          />
        ))}
      </div>
    </PanelWrapper>
  )
}

// GroupUsageSection 单个分组的额度卡片：多分组时带分组标题（备注名优先），
// 单分组时与原面板一致不显示标题。
function GroupUsageSection(props: {
  group: GroupChannelUsageGroup
  showTitle: boolean
}) {
  const { group, showTitle } = props
  if (!group.channels?.length) {
    return null
  }
  const title = group.label?.trim() || group.group
  return (
    <section className='grid gap-3'>
      {showTitle && (
        <div className='text-muted-foreground flex items-center gap-2 text-xs font-medium'>
          <span className='bg-muted inline-block h-1 w-6 rounded-full' />
          {title}
        </div>
      )}
      {group.channels.map((channel) => (
        <ChannelUsageRow key={`${group.group}-${channel.label}`} channel={channel} />
      ))}
    </section>
  )
}

const CHANNEL_STATUS_BADGES =
  CHANNEL_STATUS_CONFIG as Record<
    number,
    { variant: 'success' | 'warning' | 'danger' | 'neutral'; label: string }
  >

function ChannelUsageRow(props: { channel: GroupChannelUsageItem }) {
  const { t } = useTranslation()
  const { channel } = props
  const statusConfig = CHANNEL_STATUS_BADGES[channel.status] ?? {
    variant: 'neutral' as const,
    label: 'Unknown',
  }

  return (
    <div className='bg-background/45 rounded-xl border p-3 sm:p-4'>
      <div className='flex flex-wrap items-center gap-2'>
        <span className='text-sm font-semibold'>{channel.label}</span>
        <StatusBadge
          label={t(statusConfig.label)}
          variant={statusConfig.variant}
          size='sm'
          copyable={false}
          showDot={false}
        />
        {channel.usage?.level && (
          <span className='text-muted-foreground text-xs'>
            {t('Level')}: {channel.usage.level}
          </span>
        )}
        {channel.stale && channel.usage && (
          <span className='text-muted-foreground text-xs'>
            {t('Data updated at {{time}}', {
              time: formatTimestampToDate(channel.usage.updated_at),
            })}
          </span>
        )}
      </div>

      {!channel.usage ? (
        <p className='text-muted-foreground mt-2 text-xs'>
          {t('Quota status unknown')}
        </p>
      ) : (
        <>
          <div className='mt-3 grid gap-3 sm:grid-cols-2'>
            {channel.usage.five_hour && (
              <UsageWindowCard
                label={t('5-hour window')}
                window={channel.usage.five_hour}
              />
            )}
            {channel.usage.weekly && (
              <UsageWindowCard
                label={t('Weekly window')}
                window={channel.usage.weekly}
              />
            )}
          </div>
          {channel.usage.accounts && channel.usage.accounts.length > 1 && (
            <div className='mt-3 space-y-2'>
              {channel.usage.accounts.map((account) => (
                <div
                  key={account.label}
                  className='bg-background/60 text-muted-foreground rounded-lg border px-2.5 py-2 text-xs'
                >
                  <span className='text-foreground font-medium'>
                    {account.label}
                  </span>
                  {account.status && account.status !== 'active' && (
                    <span className='ml-1'>({account.status})</span>
                  )}
                  <span className='tabular-nums'>
                    {account.five_hour && (
                      <>
                        {' · '}
                        {t('5-hour window')}{' '}
                        {formatUsagePercent(account.five_hour.used_percent)}
                      </>
                    )}
                    {account.weekly && (
                      <>
                        {' · '}
                        {t('Weekly window')}{' '}
                        {formatUsagePercent(account.weekly.used_percent)}
                      </>
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}

function UsageWindowCard(props: { label: string; window: ZhipuUsageWindow }) {
  const { t } = useTranslation()
  const { label, window: usageWindow } = props
  const percent = Math.min(100, Math.max(0, Math.round(usageWindow.used_percent)))
  const countdown = formatUsageCountdown(usageWindow.reset_at)

  return (
    <div className='flex flex-col gap-2'>
      <div className='flex items-center justify-between gap-2'>
        <span className='text-muted-foreground text-xs font-medium'>
          {label}
        </span>
        <Tooltip>
          <TooltipTrigger
            render={
              <StatusBadge
                label={`${formatUsagePercent(usageWindow.used_percent)}${
                  countdown ? ` · ${countdown}` : ''
                }`}
                variant={getUsageVariant(usageWindow.used_percent)}
                size='sm'
                copyable={false}
                showDot={false}
              />
            }
          />
          {usageWindow.reset_at > 0 && (
            <TooltipContent>
              <p>
                {t('Resets at:')} {formatTimestampToDate(usageWindow.reset_at)}
              </p>
            </TooltipContent>
          )}
        </Tooltip>
      </div>
      <Progress value={percent} />
      {usageWindow.reset_at > 0 && (
        <p className='text-muted-foreground text-xs'>
          {countdown
            ? t('Resets in about {{countdown}} ({{time}})', {
                countdown,
                time: formatQuotaResetClock(usageWindow.reset_at),
              })
            : t('Resetting soon')}
        </p>
      )}
    </div>
  )
}

// formatQuotaResetClock 重置时刻的紧凑显示：当天只显示时分(14:23)，
// 跨天显示 月-日 时分(12-11 14:23)。
function formatQuotaResetClock(resetAt: number, now = new Date()): string {
  const t = new Date(resetAt * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  const hm = `${pad(t.getHours())}:${pad(t.getMinutes())}`
  const sameDay =
    t.getFullYear() === now.getFullYear() &&
    t.getMonth() === now.getMonth() &&
    t.getDate() === now.getDate()
  if (sameDay) {
    return hm
  }
  return `${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${hm}`
}
