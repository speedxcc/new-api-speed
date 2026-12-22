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

import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { CopyButton } from '@/components/copy-button'
import { StaticDataTable } from '@/components/data-table'
import { EmptyState } from '@/components/empty-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { formatNumber, formatTimestamp } from '@/lib/format'

import type { Decision, EventRow, Report } from './api'

const needsReview = new Set([
  'unresolved',
  'mismatch',
  'ambiguous',
  'review',
  'clock_mismatch',
])
function Trace({ id }: { id: string }) {
  return (
    <div className='flex items-center gap-1'>
      <code title={id} className='font-mono text-xs'>
        {id.slice(0, 10)}…{id.slice(-5)}
      </code>
      <CopyButton value={id} className='size-6' />
    </div>
  )
}
export function Events({
  report: r,
  busy,
  decide,
}: {
  report: Report
  busy: boolean
  decide: (d: Decision) => void
}) {
  const { t } = useTranslation()
  const [filter, setFilter] = useState('')
  const [page, setPage] = useState(0)
  const [review, setReview] = useState(false)
  const labels: Record<string, string> = {
    review: t('Needs review'),
    pending: t('Pending'),
    archived: t('Archived'),
    strike: t('Strike'),
    dismissed: t('Dismissed'),
    ambiguous: t('Ambiguous'),
    duplicate: t('Duplicate'),
    unresolved: t('Unresolved'),
    mismatch: t('Mismatch'),
    clock_mismatch: t('Time mismatch'),
  }
  const username = (uid: number | null) =>
    r.targets.find((u) => u.uid === uid)?.name
  const rows = r.events.filter(
    (e) =>
      (!review || needsReview.has(e.status)) &&
      [e.trace, e.front, e.uid, username(e.uid), e.model, e.token, e.channel]
        .join(' ')
        .toLowerCase()
        .includes(filter.trim().toLowerCase())
  )
  const max = Math.max(0, Math.ceil(rows.length / 12) - 1)
  const current = Math.min(page, max)
  return (
    <div className='space-y-3'>
      <div className='flex flex-wrap gap-2'>
        <Input
          type='search'
          className='max-w-sm'
          aria-label={t('Search risk events')}
          placeholder={t('Request ID, user ID or model')}
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value)
            setPage(0)
          }}
        />
        <Button
          variant={review ? 'default' : 'outline'}
          aria-pressed={review}
          onClick={() => {
            setReview(!review)
            setPage(0)
          }}
        >
          {t('Needs review')}
        </Button>
      </div>
      <StaticDataTable<EventRow>
        getRowKey={(e) => e.trace}
        data={rows.slice(current * 12, current * 12 + 12)}
        emptyContent={<EmptyState title={t('No matching events')} />}
        columns={[
          {
            id: 'time',
            header: t('Time'),
            cell: (e) => (
              <span className='text-xs tabular-nums'>
                {formatTimestamp(e.time)}
              </span>
            ),
          },
          {
            id: 'user',
            header: t('User'),
            cell: (e) => (
              <span className='font-medium'>
                {username(e.uid)} {e.uid ? `#${e.uid}` : '—'}
              </span>
            ),
          },
          {
            id: 'rule',
            header: t('Source'),
            cell: (e) => {
              if (e.source === 'guard') return 'Guard'
              return e.source === 'native' ? 'Sub2API' : t('Keyword')
            },
          },
          {
            id: 'model',
            header: t('Model'),
            cell: (e) => (
              <div>
                <div>{e.model}</div>
                <div className='text-muted-foreground text-xs'>
                  {t('Channel')} {e.channel ?? '—'} · Token {e.token ?? '—'}
                </div>
              </div>
            ),
          },
          {
            id: 'trace',
            header: t('Request ID'),
            cell: (e) => (
              <div>
                <Trace id={e.trace} />
                {e.front && (
                  <div className='text-muted-foreground'>
                    <Trace id={e.front} />
                  </div>
                )}
              </div>
            ),
          },
          {
            id: 'status',
            header: t('Status'),
            cell: (e) => (
              <Badge
                variant={e.status === 'strike' ? 'destructive' : 'secondary'}
                className={
                  needsReview.has(e.status)
                    ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300'
                    : ''
                }
              >
                {labels[e.status] ?? e.status}
              </Badge>
            ),
          },
          {
            id: 'actions',
            header: t('Actions'),
            cell: (e) => {
              const locked = r.holds.some((h) => h.uid === e.uid)
              const allow =
                e.status === 'strike' &&
                e.uid &&
                r.policy.users.includes(e.uid) &&
                e.time >= r.now - r.policy.hours * 3600
              if (
                locked ||
                (!needsReview.has(e.status) &&
                  !['strike', 'pending'].includes(e.status))
              ) {
                return '—'
              }
              return (
                <div className='flex items-center gap-1'>
                  <Button
                    variant='outline'
                    size='xs'
                    disabled={busy}
                    onClick={() =>
                      decide({
                        action: 'dismiss',
                        uid: e.uid ?? 0,
                        trace: e.trace,
                      })
                    }
                  >
                    {t('Dismiss')}
                  </Button>
                  {!!allow && (
                    <Button
                      variant='destructive'
                      size='xs'
                      disabled={busy}
                      onClick={() =>
                        decide({
                          action: 'ban',
                          uid: e.uid ?? 0,
                          trace: e.trace,
                        })
                      }
                    >
                      {t('Disable user')}
                    </Button>
                  )}
                </div>
              )
            },
          },
        ]}
      />
      <div className='flex flex-wrap items-center gap-2 text-xs'>
        <span className='text-muted-foreground me-auto'>
          {t(
            'Top ID is the audit trace. Bottom ID is the New API request. Latest 500 events.'
          )}
        </span>
        <Button
          size='xs'
          variant='outline'
          disabled={!current}
          onClick={() => setPage(current - 1)}
        >
          {t('Previous')}
        </Button>
        <span>
          {formatNumber(current + 1)} / {formatNumber(max + 1)}
        </span>
        <Button
          size='xs'
          variant='outline'
          disabled={current >= max}
          onClick={() => setPage(current + 1)}
        >
          {t('Next')}
        </Button>
      </div>
    </div>
  )
}
export function History({ report: r }: { report: Report }) {
  const { t } = useTranslation()
  const kinds: Record<string, string> = {
    enable: t('Enable user'),
    disable: t('Disable user'),
    warn: t('Warning'),
    dismiss: t('Dismiss event'),
  }
  const fields: Record<string, string> = {
    enabled: t('Automatic suspension'),
    users: t('Eligible users'),
    threshold: t('Threshold'),
    tiered: t('Graduated penalties'),
    temporaryAt: t('Temporary threshold'),
    minutes: t('minutes'),
    hours: t('Window'),
    groups: t('Guard rules'),
    phrases: t('Custom phrases'),
  }
  return (
    <div className='space-y-4'>
      <h3 className='font-medium'>{t('Policy changes')}</h3>
      <StaticDataTable
        data={r.policy.history ?? []}
        getRowKey={(x) => x.version}
        emptyContent={<EmptyState title={t('No changes yet')} />}
        columns={[
          { id: 'version', header: t('Version'), cell: (x) => `v${x.version}` },
          {
            id: 'time',
            header: t('Time'),
            cell: (x) => formatTimestamp(x.time),
          },
          { id: 'actor', header: t('Operator'), cell: (x) => `#${x.actor}` },
          {
            id: 'fields',
            header: t('Changes'),
            cell: (x) => x.edited.map((k) => fields[k] ?? k).join(' · '),
          },
          {
            id: 'threshold',
            header: t('Suspension policy'),
            cell: (x) => {
              if (!x.enabled) return t('Review only')
              return (
                <div>
                  {t('{{count}} strikes in {{hours}} h', {
                    count: x.threshold,
                    hours: x.hours,
                  })}
                  {x.tiered && (
                    <div className='text-muted-foreground'>
                      {t('At {{n}} strikes · {{m}} minutes', {
                        n: x.temporaryAt,
                        m: x.minutes,
                      })}
                    </div>
                  )}
                </div>
              )
            },
          },
        ]}
      />
      <h3 className='font-medium'>{t('Sub2API keywords')}</h3>
      <StaticDataTable
        data={r.keywordChanges ?? []}
        getRowKey={(x) => x.id}
        emptyContent={<EmptyState title={t('No changes yet')} />}
        columns={[
          {
            id: 'time',
            header: t('Time'),
            cell: (x) => formatTimestamp(x.time),
          },
          { id: 'actor', header: t('Operator'), cell: (x) => `#${x.actor}` },
          {
            id: 'changes',
            header: t('Changes'),
            cell: (x) => `${x.previous} → ${x.total}`,
          },
          {
            id: 'result',
            header: t('Result'),
            cell: (x) => (x.result === 'ok' ? t('Success') : t('Unconfirmed')),
          },
        ]}
      />
      <h3 className='font-medium'>{t('Account actions')}</h3>
      <StaticDataTable
        data={r.actions}
        getRowKey={(x) => x.id}
        emptyContent={<EmptyState title={t('No actions yet')} />}
        columns={[
          {
            id: 'time',
            header: t('Time'),
            cell: (x) => formatTimestamp(x.time),
          },
          {
            id: 'actor',
            header: t('Operator'),
            cell: (x) => (x.actor ? `#${x.actor}` : t('System / CLI')),
          },
          {
            id: 'user',
            header: t('User'),
            cell: (x) => (x.uid ? `#${x.uid}` : '—'),
          },
          {
            id: 'action',
            header: t('Action'),
            cell: (x) => {
              if (x.kind === 'disable') {
                return x.minutes
                  ? `${t('Temporary suspension')} · ${x.minutes} ${t('minutes')}`
                  : t('Permanent suspension')
              }
              if (x.kind === 'enable' && x.automatic) {
                return t('Automatic release')
              }
              return kinds[x.kind] ?? x.kind
            },
          },
          {
            id: 'reason',
            header: t('Reason'),
            cell: (x) => <span className='break-all'>{x.note || '—'}</span>,
          },
          {
            id: 'trace',
            header: t('Request ID'),
            cell: (x) => (x.trace ? <Trace id={x.trace} /> : '—'),
          },
          {
            id: 'result',
            header: t('Result'),
            cell: (x) => (x.result === 'ok' ? t('Success') : x.result),
          },
        ]}
      />
    </div>
  )
}
