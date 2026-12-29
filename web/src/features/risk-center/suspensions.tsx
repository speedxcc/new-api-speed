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

import { Clock3, ShieldBan, ShieldCheck, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { CopyButton } from '@/components/copy-button'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { formatTimestamp } from '@/lib/format'

import { inScope, type Decision, type Report, type Policy } from './api'

export function Stages({
  policy: p,
  set,
  busy,
}: {
  policy: Policy
  set: (v: Partial<Policy>) => void
  busy: boolean
}) {
  const { t } = useTranslation()
  return (
    <div className='space-y-3 border-t pt-4'>
      <div className='flex items-center justify-between gap-3'>
        <label htmlFor='tiered' className='font-semibold'>
          {t('Graduated penalties')}
        </label>
        <Switch
          id='tiered'
          checked={p.tiered ?? false}
          disabled={busy}
          onCheckedChange={(tiered) =>
            set({
              tiered,
              temporaryAt: Math.min(
                99,
                Math.max(2, Math.floor(p.temporaryAt || 2))
              ),
              minutes: Math.min(
                525600,
                Math.max(1, Math.floor(p.minutes || 1440))
              ),
            })
          }
        />
      </div>
      {p.tiered && (
        <>
          <div className='grid gap-3 sm:grid-cols-2'>
            <div className='space-y-2'>
              <label htmlFor='temporaryAt'>{t('Temporary threshold')}</label>
              <Input
                id='temporaryAt'
                type='number'
                min={2}
                max={p.threshold - 1}
                disabled={busy}
                value={p.temporaryAt || ''}
                onChange={(e) => set({ temporaryAt: Number(e.target.value) })}
              />
            </div>
            <div className='space-y-2'>
              <label htmlFor='minutes'>
                {t('Duration in minutes (1–525600)')}
              </label>
              <Input
                id='minutes'
                type='number'
                min={1}
                max={525600}
                disabled={busy}
                value={p.minutes || ''}
                onChange={(e) => set({ minutes: Number(e.target.value) })}
              />
            </div>
          </div>
          {(p.temporaryAt ?? 2) >= p.threshold && (
            <p role='alert' className='text-destructive text-xs'>
              {t('Temporary threshold')} &lt; {t('Permanent threshold (2–100)')}
            </p>
          )}
          <ol className='bg-muted/50 space-y-2 rounded-lg p-3 text-sm'>
            <li className='flex items-center gap-2'>
              <TriangleAlert className='size-4 text-amber-600' />
              {t('First strike · dashboard warning')}
            </li>
            <li className='flex items-center gap-2'>
              <Clock3 className='size-4 text-blue-600' />
              {t('At {{n}} strikes · {{m}} minutes', {
                n: p.temporaryAt,
                m: p.minutes,
              })}
            </li>
            <li className='flex items-center gap-2'>
              <ShieldBan className='size-4 text-rose-600' />
              {t('At {{n}} strikes · permanent', { n: p.threshold })}
            </li>
          </ol>
          <p className='text-muted-foreground text-xs leading-5'>
            {t(
              'After automatic release, prior strikes carry over for one window. A new strike is required to escalate. Manual release resets the count.'
            )}
          </p>
        </>
      )}
      {!p.tiered && (
        <p className='text-muted-foreground text-xs'>
          {t('At {{n}} strikes · permanent', { n: p.threshold })}
        </p>
      )}
    </div>
  )
}
export function BanOptions({
  op,
  set,
  busy,
}: {
  op: Decision
  set: (v: Decision) => void
  busy: boolean
}) {
  const { t } = useTranslation()
  const temp = op.minutes !== undefined && op.minutes !== 0
  return (
    <div className='space-y-4 text-sm'>
      <div className='grid grid-cols-2 gap-2'>
        {[true, false].map((mode) => (
          <Button
            key={String(mode)}
            type='button'
            disabled={busy}
            aria-pressed={mode === temp}
            variant={mode === temp ? 'default' : 'outline'}
            onClick={() => set({ ...op, minutes: mode ? 1440 : 0 })}
          >
            {mode ? t('Temporary suspension') : t('Permanent suspension')}
          </Button>
        ))}
      </div>
      {temp && (
        <div className='space-y-2'>
          <label htmlFor='manualMinutes'>
            {t('Duration in minutes (1–525600)')}
          </label>
          <Input
            id='manualMinutes'
            type='number'
            disabled={busy}
            min={1}
            max={525600}
            value={op.minutes === -1 ? '' : op.minutes}
            onChange={(e) =>
              set({ ...op, minutes: Number(e.target.value) || -1 })
            }
          />
        </div>
      )}
      <div className='space-y-2'>
        <label htmlFor='banNote'>
          {t('Reason')} {op.trace ? '' : '*'}
        </label>
        <Input
          id='banNote'
          disabled={busy}
          maxLength={160}
          value={op.note ?? ''}
          onChange={(e) => set({ ...op, note: e.target.value })}
        />
      </div>
    </div>
  )
}
export function Suspensions({
  r,
  busy,
  decide,
}: {
  r: Report
  busy: boolean
  decide: (d: Decision) => void
}) {
  const { t } = useTranslation()
  const [search, setSearch] = useState('')
  const [only, setOnly] = useState(false)
  const holds = new Map(r.holds.map((h) => [h.uid, h]))
  const paused = r.holds.filter((h) => h.stage !== 'disabled').length
  const temporary = r.holds.filter(
    (h) => h.stage === 'disabled' && h.expires
  ).length
  const metrics = [
    {
      label: t('Temporary suspension'),
      icon: Clock3,
      n: temporary,
      color: 'text-blue-600 bg-blue-500/10',
    },
    {
      label: t('Permanent suspension'),
      icon: ShieldBan,
      n: r.holds.length - temporary - paused,
      color: 'text-rose-600 bg-rose-500/10',
    },
    {
      label: t('Warning'),
      icon: TriangleAlert,
      n: r.targets.filter((u) => u.warning).length,
      color: 'text-amber-600 bg-amber-500/10',
    },
    {
      label: t('Needs review'),
      icon: ShieldCheck,
      n: paused,
      color: 'text-violet-600 bg-violet-500/10',
    },
  ]
  const users = r.targets
    .filter((u) => {
      const h = holds.get(u.uid)
      return (
        (!only || h) &&
        [u.name, `#${u.uid}`, h?.trace, h?.front, h?.note]
          .join(' ')
          .toLowerCase()
          .includes(search.trim().toLowerCase())
      )
    })
    .sort((a, b) => Number(holds.has(b.uid)) - Number(holds.has(a.uid)))
  return (
    <div className='space-y-4'>
      <div className='grid grid-cols-2 gap-3 lg:grid-cols-4'>
        {metrics.map((m) => (
          <div
            key={m.label}
            className='bg-card flex items-center gap-3 rounded-xl border p-4'
          >
            <div
              className={`hidden size-10 shrink-0 place-items-center rounded-xl sm:grid ${m.color}`}
            >
              <m.icon className='size-5' />
            </div>
            <div>
              <div className='text-muted-foreground text-xs'>{m.label}</div>
              <strong className='text-2xl tabular-nums'>{m.n}</strong>
            </div>
          </div>
        ))}
      </div>
      <div className='flex flex-wrap items-center justify-between gap-3'>
        <Input
          className='max-w-sm'
          aria-label={t('Search name, ID, request or reason')}
          placeholder={t('Search name, ID, request or reason')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className='flex items-center gap-2'>
          <label htmlFor='only-held'>{t('Suspended only')}</label>
          <Switch id='only-held' checked={only} onCheckedChange={setOnly} />
        </div>
      </div>
      <div className='bg-card divide-y rounded-xl border'>
        {users.length === 0 && (
          <p className='text-muted-foreground p-8 text-center'>
            {t('No results')}
          </p>
        )}
        {users.map((u) => {
          const h = holds.get(u.uid)
          const held = h?.stage === 'disabled'
          const left = h?.expires ? Math.max(0, h.expires - r.now) : 0
          let status = u.warning ? t('Warning') : t('Available')
          if (h) status = t('Check service')
          if (held) {
            status = h?.expires
              ? t('Temporary suspension')
              : t('Permanent suspension')
          }
          let source
          if (h?.source === 'keyword') source = t('Keyword')
          if (h?.source === 'native') source = 'Sub2API'
          return (
            <div
              key={u.uid}
              className='flex flex-wrap items-center justify-between gap-4 p-5'
            >
              <div className='min-w-0 space-y-2'>
                <div className='flex flex-wrap items-center gap-2'>
                  <strong>{u.name}</strong>
                  <span className='text-muted-foreground'>#{u.uid}</span>
                  <Badge variant={held ? 'destructive' : 'secondary'}>
                    {status}
                  </Badge>
                  <span className='text-muted-foreground text-xs'>
                    {t('Strike')} · {u.strikes} / {r.policy.threshold}
                  </span>
                </div>
                {!!u.carry && (
                  <p>
                    {t('Carried strikes')} · {u.carry}
                  </p>
                )}
                {h && (
                  <>
                    <div className='text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-xs'>
                      {h.started && (
                        <span>
                          {t('Start time')} · {formatTimestamp(h.started)}
                        </span>
                      )}
                      {!!h.expires && (
                        <>
                          <span>
                            {t('Expires at')} · {formatTimestamp(h.expires)}
                          </span>
                          <span className='text-blue-600'>
                            {t('{{n}} min remaining', {
                              n: Math.ceil(left / 60),
                            })}
                          </span>
                        </>
                      )}
                    </div>
                    <p className='break-all'>
                      {t('Reason')} · {h.note || source || t('Manual')} ·{' '}
                      {h.manual ? t('Manual') : t('Automatic suspension')}
                      {h.model && (
                        <>
                          {' '}
                          · {h.model} · {t('Channel')} #{h.channel}
                        </>
                      )}
                    </p>
                    <div className='text-muted-foreground flex items-center gap-1 text-xs break-all'>
                      {h.front || h.trace}
                      <CopyButton value={h.front || h.trace} />
                    </div>
                  </>
                )}
              </div>
              {h ? (
                <Button
                  size='sm'
                  variant='outline'
                  disabled={busy || !held}
                  onClick={() =>
                    decide({ action: 'release', uid: u.uid, trace: h.trace })
                  }
                >
                  {t('Enable user')}
                </Button>
              ) : (
                <Button
                  size='sm'
                  variant='outline'
                  disabled={busy || !inScope(r.policy, u.uid)}
                  onClick={() =>
                    decide({
                      action: 'ban',
                      uid: u.uid,
                      trace: u.trace ?? '',
                      minutes: r.policy.minutes ?? 1440,
                    })
                  }
                >
                  <ShieldBan />
                  {t('Disable user')}
                </Button>
              )}
            </div>
          )
        })}
      </div>
      <p className='text-muted-foreground text-xs'>
        {r.policy.scope === 'all'
          ? t(
              'New users are included automatically. Administrators are always exempt.'
            )
          : t(
              'Only listed accounts are eligible. Counts reflect the saved policy.'
            )}
      </p>
    </div>
  )
}
