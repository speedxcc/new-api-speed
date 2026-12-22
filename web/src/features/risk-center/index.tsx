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

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Activity,
  CircleAlert,
  RefreshCw,
  ShieldBan,
  Users,
} from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { ErrorState } from '@/components/error-state'
import { SectionPageLayout } from '@/components/layout'
import { LoadingState } from '@/components/loading-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  SecureVerificationDialog,
  useSecureVerification,
} from '@/features/auth/secure-verification'
import { formatNumber } from '@/lib/format'
import { handleServerError } from '@/lib/handle-server-error'

import {
  change,
  draft,
  report,
  riskKey,
  valid,
  type Decision,
  type Policy,
  type Report,
} from './api'
import { Editor } from './editor'
import { Events, History } from './events'
import { NativeKeywords } from './keywords'
import { BanOptions, Suspensions } from './suspensions'

export function SuspensionPage() {
  return <RiskCenter management />
}

export function RiskCenter({
  management = false,
}: { management?: boolean } = {}) {
  const { t } = useTranslation()
  const query = useQuery({
    queryKey: riskKey,
    queryFn: report,
    refetchInterval: management ? 5000 : 15000,
    retry: 1,
  })
  const r = query.data
  const healthy =
    r &&
    !query.isError &&
    Math.abs(r.now - r.heartbeat) < 60 &&
    (r.guardEnabled === false || r.guardVersion === r.policy.version)
  return (
    <SectionPageLayout>
      <SectionPageLayout.Title>
        <span className='inline-flex items-center gap-3'>
          {management ? t('Suspension management') : t('Risk center')}
          {r && (
            <Badge
              variant='outline'
              className={
                healthy
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-amber-600'
              }
            >
              <span className='size-1.5 rounded-full bg-current' />
              {healthy ? t('Online') : t('Check service')}
            </Badge>
          )}
        </span>
      </SectionPageLayout.Title>
      <SectionPageLayout.Actions>
        <Button
          size='sm'
          variant='outline'
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          <RefreshCw className={query.isFetching ? 'animate-spin' : ''} />
          {t('Refresh')}
        </Button>
      </SectionPageLayout.Actions>
      <SectionPageLayout.Content>
        {query.isPending && <LoadingState />}
        {query.isError && (
          <ErrorState
            title={t('Risk service unavailable')}
            onRetry={() => void query.refetch()}
          />
        )}
        {r && (
          <Panel management={management} report={r} offline={query.isError} />
        )}
      </SectionPageLayout.Content>
    </SectionPageLayout>
  )
}
function Panel({
  report: r,
  offline,
  management,
}: {
  report: Report
  offline: boolean
  management: boolean
}) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [selectedTab, setTab] = useState(management ? 'suspensions' : 'events')
  const guard = r.guardEnabled !== false
  const tab = selectedTab === 'rules' && !guard ? 'keywords' : selectedTab
  const [edit, setEdit] = useState<Policy | null>(null)
  const [op, setOp] = useState<Decision | 'config' | null>(null)
  const verify = useSecureVerification()
  const policy = edit ?? draft(r.policy)
  const dirty = JSON.stringify(policy) !== JSON.stringify(draft(r.policy))
  const stale = edit !== null && edit.version !== r.policy.version
  const banning = op && op !== 'config' && op.action === 'ban' ? op : null
  const duration = banning?.minutes ?? 0
  const invalidBan =
    !!banning &&
    (!Number.isInteger(duration) ||
      duration < 0 ||
      duration > 525600 ||
      (!banning.trace && !banning.note?.trim()))
  const metrics = [
    {
      name: t('Blocked · 24h'),
      value: r.stats.total,
      icon: ShieldBan,
      color: 'text-rose-600 bg-rose-500/10',
    },
    {
      name: t('Affected users · 24h'),
      value: r.stats.users,
      icon: Users,
      color: 'text-sky-600 bg-sky-500/10',
    },
    {
      name: t('Awaiting review · latest 500'),
      value: r.events.filter((e) =>
        [
          'review',
          'unresolved',
          'mismatch',
          'ambiguous',
          'clock_mismatch',
        ].includes(e.status)
      ).length,
      icon: CircleAlert,
      color: 'text-amber-600 bg-amber-500/10',
    },
    {
      name: t('Active holds'),
      value: r.holds.length,
      icon: Activity,
      color: 'text-violet-600 bg-violet-500/10',
    },
  ]
  const actionLabels = {
    config: t('Save changes'),
    ban: t('Disable user'),
    release: t('Enable user'),
    dismiss: t('Dismiss event'),
  }
  const title = op ? actionLabels[op === 'config' ? op : op.action] : ''
  const mutate = useMutation({
    mutationFn: async (value: Decision | 'config') => {
      if (value === 'config') return change<Policy>('config', policy)
      let token: string | undefined
      if (value.action !== 'dismiss') {
        const result = await verify.requestVerification({
          scope: 'admin.user.manage',
          context: {
            user_id: value.uid,
            action: value.action === 'ban' ? 'disable' : 'enable',
          },
          title:
            value.action === 'ban'
              ? t('Verify to disable user')
              : t('Verify to enable user'),
          description: t(
            'Confirm your identity before changing the account {{username}}.',
            { username: `#${value.uid}` }
          ),
        })
        if (!result) return null
        token = result.proof_token
      }
      await change('action', value, token)
      return true
    },
    onSuccess: (res, value) => {
      if (res === null) return
      if (value === 'config') setEdit(null)
      toast.success(t('Operation successful'))
    },
    onError: (err) => {
      if (err.message === 'stale_policy') {
        toast.error(t('Configuration changed. Reload before saving.'))
      } else {
        handleServerError(err, t('Action failed. Refresh and check the event.'))
      }
    },
    onSettled: () => {
      setOp(null)
      void qc.invalidateQueries({ queryKey: riskKey })
    },
  })
  const busy = mutate.isPending || offline
  const decide = (x: Decision) =>
    setOp(x.action === 'ban' ? { minutes: r.policy.minutes ?? 1440, ...x } : x)
  return (
    <div className='space-y-5'>
      {!management && (
        <div className='grid grid-cols-2 gap-3 lg:grid-cols-4'>
          {metrics.map((m) => (
            <div
              key={m.name}
              className='bg-card flex items-center gap-3 rounded-xl border p-3 sm:p-4'
            >
              <span
                className={`hidden size-10 shrink-0 place-items-center rounded-xl sm:grid ${m.color}`}
              >
                <m.icon className='size-5' />
              </span>
              <div>
                <div className='text-muted-foreground text-xs'>{m.name}</div>
                <strong className='text-2xl font-semibold tabular-nums'>
                  {formatNumber(m.value)}
                </strong>
              </div>
            </div>
          ))}
        </div>
      )}
      <div className='bg-muted/40 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border px-4 py-3 text-sm'>
        <Badge variant={r.policy.enabled ? 'default' : 'secondary'}>
          {r.policy.enabled ? t('Automatic suspension') : t('Review only')}
        </Badge>
        <span>
          {t('{{count}} strikes in {{hours}} h', {
            count: r.policy.threshold,
            hours: r.policy.hours,
          })}
        </span>
        {r.policy.tiered && (
          <Badge variant='outline'>
            {t('Graduated penalties')} ·{' '}
            {t('At {{n}} strikes · {{m}} minutes', {
              n: r.policy.temporaryAt,
              m: r.policy.minutes,
            })}
          </Badge>
        )}
        <span className='text-muted-foreground'>
          {t('Channels')} {r.channels.join(' / ')}
        </span>
        <span className='text-muted-foreground ms-auto text-xs'>
          {t('Policy version')} {r.policy.version} ·{' '}
          {guard
            ? `Guard ${r.guardVersion || '—'}`
            : t('Native mode · Guard off')}
        </span>
      </div>
      <Tabs
        value={tab}
        onValueChange={(v) => setTab(String(v))}
        className='gap-4'
      >
        <div className='overflow-x-auto'>
          <TabsList variant='line'>
            {management ? (
              <TabsTrigger value='suspensions'>{t('Accounts')}</TabsTrigger>
            ) : (
              <>
                <TabsTrigger value='events'>{t('Risk events')}</TabsTrigger>
                {guard && (
                  <TabsTrigger value='rules'>
                    {t('Detection rules')}
                  </TabsTrigger>
                )}
                <TabsTrigger value='keywords'>
                  {t('Sub2API keywords')}
                </TabsTrigger>
              </>
            )}
            <TabsTrigger value='policy'>{t('Suspension policy')}</TabsTrigger>
            <TabsTrigger value='history'>{t('Action history')}</TabsTrigger>
          </TabsList>
        </div>
        {dirty && tab !== 'keywords' && (
          <div className='flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3'>
            <span className='me-auto text-sm' role='status'>
              {stale
                ? t('Configuration changed. Reload before saving.')
                : t('Unsaved rules and policy')}
            </span>
            <Button
              size='sm'
              variant='outline'
              disabled={busy}
              onClick={() => setEdit(null)}
            >
              {t('Discard changes')}
            </Button>
            <Button
              size='sm'
              disabled={!valid(policy) || stale || busy}
              onClick={() => setOp('config')}
            >
              {t('Save changes')}
            </Button>
          </div>
        )}
        {management && (
          <TabsContent value='suspensions'>
            <Suspensions r={r} busy={busy} decide={decide} />
          </TabsContent>
        )}
        <TabsContent value='events'>
          <Events report={r} busy={busy} decide={decide} />
        </TabsContent>
        {(['rules', 'policy'] as const).map((mode) =>
          mode === 'rules' && !guard ? null : (
            <TabsContent value={mode} key={mode}>
              <Editor
                mode={mode}
                policy={policy}
                set={setEdit}
                report={r}
                busy={busy}
                decide={decide}
              />
            </TabsContent>
          )
        )}
        <TabsContent value='keywords' keepMounted>
          <NativeKeywords active={tab === 'keywords'} />
        </TabsContent>
        <TabsContent value='history'>
          <History report={r} />
        </TabsContent>
      </Tabs>
      <ConfirmDialog
        open={!!op && !verify.isActive}
        onOpenChange={(open) => {
          if (!open && !busy) setOp(null)
        }}
        title={title}
        confirmText={title}
        desc={
          op === 'config' ? (
            t(
              'Apply the policy? Existing strikes can trigger suspension immediately. Current suspensions keep their deadlines.'
            )
          ) : (
            <span className='break-all'>
              {t('User')} #{op?.uid || '—'}{' '}
              {r.targets.find((u) => u.uid === op?.uid)?.name} · {op?.trace}
            </span>
          )
        }
        disabled={busy || invalidBan}
        handleConfirm={() => {
          if (op && !busy && !invalidBan) mutate.mutate(op)
        }}
        isLoading={mutate.isPending}
        destructive={!!banning}
      >
        {banning && <BanOptions op={banning} set={setOp} busy={busy} />}
        {op && op !== 'config' && op.action === 'release' && (
          <p className='text-sm'>
            {t('Manual release clears all strikes and escalation progress.')}
          </p>
        )}
      </ConfirmDialog>
      <SecureVerificationDialog {...verify.dialogProps} />
    </div>
  )
}
