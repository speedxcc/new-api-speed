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
import { useQueryClient } from '@tanstack/react-query'
import { Loader2, RefreshCw, DollarSign } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import {
  CodeBlock,
  CodeBlockCopyButton,
} from '@/components/ai-elements/code-block'
import { Dialog } from '@/components/dialog'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { IconBadge } from '@/components/ui/icon-badge'
import { Progress } from '@/components/ui/progress'
import { toIntlLocale } from '@/i18n/languages'
import { formatTimestampToDate } from '@/lib/format'
import { handleServerError } from '@/lib/handle-server-error'
import { createServerError } from '@/lib/server-error-message'

import { getCodexUsage, getZhipuUsage, updateChannelBalance } from '../../api'
import {
  channelsQueryKeys,
  formatUsageCountdown,
  formatUsagePercent,
  isPlanUsageChannel,
} from '../../lib'
import type {
  ZhipuPlanAccountUsage,
  ZhipuUsageInfo,
  ZhipuUsageWindow,
} from '../../types'
import { formatChannelBalanceSummary } from '../../lib/channel-balance'
import { ChannelBalanceDetails } from '../channel-balance-details'
import { useChannels } from '../channels-provider'
import {
  CodexUsageDialog,
  type CodexUsageDialogData,
} from './codex-usage-dialog'

type BalanceQueryDialogProps = {
  initialRawResponse?: string
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function BalanceQueryDialog(props: BalanceQueryDialogProps) {
  const { t, i18n } = useTranslation()
  const { currentRow, setCurrentRow } = useChannels()
  const queryClient = useQueryClient()
  const [isQuerying, setIsQuerying] = useState(false)
  const [balance, setBalance] = useState<number | null>(null)
  const [balanceUpdatedTime, setBalanceUpdatedTime] = useState<number | null>(
    null
  )
  const [rawResponse, setRawResponse] = useState<string | null>(
    props.initialRawResponse ?? null
  )
  const [codexUsageResponse, setCodexUsageResponse] =
    useState<CodexUsageDialogData | null>(null)
  const [zhipuUsage, setZhipuUsage] = useState<ZhipuUsageInfo | null>(null)

  const isCodex = currentRow?.type === 57
  const isZhipu = currentRow ? isPlanUsageChannel(currentRow) : false

  const handleQueryCodexUsage = async () => {
    const row = currentRow
    if (!row) return
    setIsQuerying(true)
    try {
      const res = await getCodexUsage(row.id)
      if (!res.success) {
        throw createServerError(res, t('Failed to fetch usage'))
      }
      setCodexUsageResponse(res)
    } catch (error: unknown) {
      handleServerError(error, t('Failed to fetch usage'))
    } finally {
      setIsQuerying(false)
    }
  }

  const handleQueryZhipuUsage = async () => {
    const row = currentRow
    if (!row) return
    setIsQuerying(true)
    try {
      const res = await getZhipuUsage(row.id)
      if (!res.success || !res.data) {
        throw new Error(res.message || t('Failed to fetch usage'))
      }
      setZhipuUsage(res.data)
      void queryClient.invalidateQueries({
        queryKey: channelsQueryKeys.lists(),
      })
    } catch (error: unknown) {
      toast.error(
        error instanceof Error ? error.message : t('Failed to fetch usage')
      )
    } finally {
      setIsQuerying(false)
    }
  }

  useEffect(() => {
    if (!isCodex) return
    if (!props.open) return
    handleQueryCodexUsage()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open, isCodex])

  useEffect(() => {
    if (!isZhipu) return
    if (!props.open) return
    handleQueryZhipuUsage()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open, isZhipu])

  if (!currentRow) return null

  const handleQueryBalance = async () => {
    setIsQuerying(true)
    try {
      const response = await updateChannelBalance(currentRow.id)
      if (response.success && response.balance !== undefined) {
        const newBalance = response.balance
        const now = Math.floor(Date.now() / 1000)

        setBalance(newBalance)
        setBalanceUpdatedTime(now)
        toast.success(t('Balance updated successfully'))

        // Update currentRow immediately with new balance and timestamp
        setCurrentRow({
          ...currentRow,
          balance: newBalance,
          balance_updated_time: now,
          balance_detail: response.balance_detail ?? currentRow.balance_detail,
        })

        // Invalidate queries to refresh the table
        await queryClient.invalidateQueries({
          queryKey: channelsQueryKeys.lists(),
        })
        setRawResponse(null)
      } else if (response.success && response.raw_response !== undefined) {
        setRawResponse(response.raw_response)
      } else {
        handleServerError(response, t('Failed to query balance'))
      }
    } catch (error: unknown) {
      handleServerError(error, t('Failed to query balance'))
    } finally {
      setIsQuerying(false)
    }
  }

  const handleClose = () => {
    setBalance(null)
    setBalanceUpdatedTime(null)
    setRawResponse(null)
    setCodexUsageResponse(null)
    setZhipuUsage(null)
    props.onOpenChange(false)
  }

  // The detail is the upstream's own currency and limits, kept on the row.
  const formatBalance = (bal: number) =>
    formatChannelBalanceSummary(currentRow.balance_detail, bal, {
      digitsLarge: 2,
      digitsSmall: 4,
      abbreviate: false,
      locale: toIntlLocale(i18n.resolvedLanguage || i18n.language),
    })

  const formatDate = (timestamp: number) => {
    if (!timestamp) return 'Never'
    return formatTimestampToDate(timestamp)
  }

  if (isCodex) {
    return (
      <CodexUsageDialog
        open={props.open}
        onOpenChange={(v) => {
          if (!v) handleClose()
        }}
        channelName={currentRow.name}
        channelId={currentRow.id}
        response={codexUsageResponse}
        onRefresh={handleQueryCodexUsage}
        isRefreshing={isQuerying}
      />
    )
  }

  if (isZhipu) {
    return (
      <Dialog
        open={props.open}
        onOpenChange={handleClose}
        title={t('Plan Usage')}
        description={
          <>
            {t('Plan usage for:')}
            <strong>{currentRow.name}</strong>
          </>
        }
        contentHeight='auto'
        bodyClassName='space-y-4'
        footer={
          <Button variant='outline' onClick={handleClose} disabled={isQuerying}>
            {t('Close')}
          </Button>
        }
      >
        <div className='space-y-4 py-4'>
          {(zhipuUsage?.level || zhipuUsage?.mcp_monthly) && (
            <div className='text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-xs'>
              {zhipuUsage?.level && (
                <span>
                  {t('Level')}: {zhipuUsage.level}
                </span>
              )}
              {zhipuUsage?.mcp_monthly && (
                <span>
                  {t('MCP Monthly')}: {zhipuUsage.mcp_monthly.used}/
                  {zhipuUsage.mcp_monthly.total}
                </span>
              )}
            </div>
          )}
          <div className='grid grid-cols-1 gap-3 md:grid-cols-2'>
            <ZhipuWindowCard
              title={t('5-Hour Window')}
              window={zhipuUsage?.five_hour}
            />
            <ZhipuWindowCard
              title={t('Weekly Window')}
              window={zhipuUsage?.weekly}
            />
          </div>
          {zhipuUsage &&
            zhipuUsage.accounts &&
            zhipuUsage.accounts.length > 1 && (
              <div className='space-y-2'>
                <div className='text-foreground text-sm font-medium'>
                  {t('Account usage')}
                </div>
                {zhipuUsage.accounts.map((account) => (
                  <AccountUsageRow key={account.label} account={account} />
                ))}
              </div>
            )}
          {zhipuUsage && zhipuUsage.updated_at > 0 && (
            <div className='text-muted-foreground text-xs'>
              {t('Last updated:')}{' '}
              {formatTimestampToDate(zhipuUsage.updated_at)}
            </div>
          )}
          <Button
            className='w-full'
            onClick={handleQueryZhipuUsage}
            disabled={isQuerying}
          >
            {isQuerying && <Loader2 className='mr-2 h-4 w-4 animate-spin' />}
            {!isQuerying && <RefreshCw className='mr-2 h-4 w-4' />}
            {isQuerying ? t('Querying...') : t('Refresh Plan Usage')}
          </Button>
        </div>
      </Dialog>
    )
  }

  return (
    <Dialog
      open={props.open}
      onOpenChange={handleClose}
      title={t('Query Balance')}
      description={
        <>
          {t('Update balance for:')}
          <strong>{currentRow.name}</strong>
        </>
      }
      contentHeight='auto'
      bodyClassName='space-y-4'
      footer={
        <Button variant='outline' onClick={handleClose} disabled={isQuerying}>
          {t('Close')}
        </Button>
      }
    >
      <div className='space-y-4 py-4'>
        {rawResponse !== null ? (
          <>
            <Alert>
              <AlertTitle>{t('Balance response not recognized')}</AlertTitle>
              <AlertDescription>
                {t(
                  'The upstream response is valid JSON, but it does not match the OpenAI credit_summary format. The channel balance was not updated.'
                )}
              </AlertDescription>
            </Alert>
            <CodeBlock
              code={rawResponse}
              language='json'
              maxExpandedLines={24}
              showLineNumbers
              title={t('Upstream JSON response')}
            >
              <CodeBlockCopyButton />
            </CodeBlock>
          </>
        ) : (
          <>
            {/* Current Balance Display */}
            <div className='bg-muted/50 rounded-lg border p-4'>
              <div className='text-muted-foreground mb-2 flex items-center gap-2 text-sm'>
                <IconBadge tone='success' size='xs'>
                  <DollarSign />
                </IconBadge>
                <span>{t('Current Balance')}</span>
              </div>
              <div className='text-2xl font-bold'>
                {balance !== null
                  ? formatBalance(balance)
                  : formatBalance(currentRow.balance)}
              </div>
              <ChannelBalanceDetails
                result={currentRow.balance_detail}
                className='mt-2'
              />
              <div className='text-muted-foreground mt-2 text-xs'>
                {t('Last updated:')}{' '}
                {formatDate(
                  balanceUpdatedTime ?? currentRow.balance_updated_time
                )}
              </div>
            </div>
          </>
        )}

        {/* Balance Update Button */}
        <Button
          className='w-full'
          onClick={handleQueryBalance}
          disabled={isQuerying}
        >
          {isQuerying && <Loader2 className='mr-2 h-4 w-4 animate-spin' />}
          {!isQuerying && <RefreshCw className='mr-2 h-4 w-4' />}
          {isQuerying ? t('Querying...') : t('Update Balance')}
        </Button>
      </div>
    </Dialog>
  )
}

// AccountUsageRow 账号池里单个账号的窗口用量行（Sub2API 渠道，名称已脱敏）
function AccountUsageRow(props: { account: ZhipuPlanAccountUsage }) {
  const { t } = useTranslation()
  const { account } = props
  const statusKey =
    account.status && account.status !== 'active'
      ? ` (${account.status})`
      : ''

  return (
    <div className='bg-muted/40 rounded-lg border p-2.5'>
      <div className='mb-1.5 flex items-center justify-between gap-2'>
        <span className='text-sm font-medium'>
          {account.label}
          {statusKey && (
            <span className='text-muted-foreground ml-1 text-xs'>
              {statusKey}
            </span>
          )}
        </span>
        {account.plan_type && (
          <span className='text-muted-foreground text-xs'>
            {t('Plan')}: {account.plan_type}
          </span>
        )}
      </div>
      <div className='text-muted-foreground grid grid-cols-2 gap-2 text-xs'>
        <span>
          {t('5-Hour Window')}:{' '}
          <span className='text-foreground tabular-nums'>
            {account.five_hour
              ? formatUsagePercent(account.five_hour.used_percent)
              : '-'}
          </span>
        </span>
        <span>
          {t('Weekly Window')}:{' '}
          <span className='text-foreground tabular-nums'>
            {account.weekly
              ? formatUsagePercent(account.weekly.used_percent)
              : '-'}
          </span>
        </span>
        <span className='col-span-2'>
          {t('Resets in:')}{' '}
          <span className='text-foreground tabular-nums'>
            {account.five_hour?.reset_at
              ? formatUsageCountdown(account.five_hour.reset_at) || '-'
              : account.weekly?.reset_at
                ? formatUsageCountdown(account.weekly.reset_at) || '-'
                : '-'}
          </span>
        </span>
      </div>
    </div>
  )
}

function ZhipuWindowCard(props: {
  title: string
  window?: ZhipuUsageWindow
}) {  const { t } = useTranslation()
  const { window } = props
  const percent =
    window && Number.isFinite(window.used_percent)
      ? Math.round(window.used_percent)
      : null
  const countdown = window ? formatUsageCountdown(window.reset_at) : ''

  return (
    <Card size='sm' className='gap-0 py-0'>
      <CardHeader className='p-3 pb-2'>
        <div className='flex items-start justify-between gap-3'>
          <CardTitle className='text-sm font-semibold'>{props.title}</CardTitle>
          <div
            className='text-xl leading-none font-semibold tabular-nums'
            aria-label={`${props.title} used: ${percent}%`}
          >
            {percent !== null ? `${percent}%` : '-'}
          </div>
        </div>
      </CardHeader>
      <CardContent className='p-3 pt-0'>
        {percent !== null ? (
          <Progress value={percent} className='mt-1' />
        ) : (
          <div className='text-muted-foreground mt-1 text-sm'>-</div>
        )}
        <div className='mt-3 grid grid-cols-1 gap-2 text-xs sm:grid-cols-2'>
          <div className='min-w-0'>
            <div className='text-muted-foreground text-[11px]'>
              {t('Reset at:')}
            </div>
            <div className='break-all tabular-nums'>
              {window && window.reset_at > 0
                ? formatTimestampToDate(window.reset_at)
                : '-'}
            </div>
          </div>
          <div className='min-w-0 sm:text-right'>
            <div className='text-muted-foreground text-[11px]'>
              {t('Resets in:')}
            </div>
            <div className='tabular-nums'>{countdown || '-'}</div>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
