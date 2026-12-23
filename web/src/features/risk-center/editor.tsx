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

import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { formatNumber } from '@/lib/format'

import { valid, type Decision, type Policy, type Report } from './api'
import { Stages } from './suspensions'

type Props = {
  policy: Policy
  set: (p: Policy) => void
  report: Report
  busy: boolean
  decide: (d: Decision) => void
}
function toggle<T>(list: T[], value: T) {
  return list.includes(value)
    ? list.filter((x) => x !== value)
    : [...list, value]
}
export function Editor({ policy: p, set, report: r, busy, decide }: Props) {
  const { t } = useTranslation()
  const update = (patch: Partial<Policy>) => {
    set({ ...p, ...patch })
  }
  return (
    <div className='space-y-4'>
      {!valid(p) && (
        <p role='alert' className='text-destructive text-sm'>
          {t('Check the penalty limits and eligible users.')}
        </p>
      )}
      <div className='grid gap-4 lg:grid-cols-2'>
        <div className='bg-card space-y-5 rounded-xl border p-5'>
          <div className='flex items-center justify-between'>
            <label htmlFor='risk-enabled' className='font-semibold'>
              {t('Automatic suspension')}
            </label>
            <Switch
              id='risk-enabled'
              aria-label={t('Automatic suspension')}
              checked={p.enabled}
              disabled={busy}
              onCheckedChange={(enabled) => update({ enabled })}
            />
          </div>
          <p className='text-muted-foreground text-sm'>
            {t(
              'Sub2API handles detection. When disabled, new events go to review without strikes.'
            )}
          </p>
          <div className='grid gap-3 sm:grid-cols-2'>
            {(['threshold', 'hours'] as const).map((k) => (
              <div className='space-y-2' key={k}>
                <label htmlFor={k} className='text-sm'>
                  {k === 'hours'
                    ? t('Window in hours (1–168)')
                    : t('Permanent threshold (2–100)')}
                </label>
                <Input
                  id={k}
                  type='number'
                  min={k === 'hours' ? 1 : 2}
                  max={k === 'hours' ? 168 : 100}
                  value={p[k] || ''}
                  disabled={busy}
                  onChange={(e) => update({ [k]: Number(e.target.value) })}
                />
              </div>
            ))}
          </div>
          <Stages policy={p} set={update} busy={busy} />
        </div>
        <div className='bg-card space-y-3 rounded-xl border p-5'>
          <h3 className='font-semibold'>{t('Eligible users')}</h3>
          <p className='text-muted-foreground text-sm'>
            {t(
              'Only listed accounts are eligible. Counts reflect the saved policy.'
            )}
          </p>
          {r.targets.map((user) => {
            const hold = r.holds.find((h) => h.uid === user.uid)
            return (
              <div className='space-y-2 border-t pt-4' key={user.uid}>
                <div className='flex items-center gap-3'>
                  <label
                    className='grow text-sm font-medium'
                    htmlFor={`user-${user.uid}`}
                  >
                    {user.name} · #{user.uid}
                  </label>
                  <span className='font-mono text-sm'>
                    {formatNumber(user.strikes)} /{' '}
                    {formatNumber(r.policy.threshold)}
                  </span>
                  <Switch
                    id={`user-${user.uid}`}
                    aria-label={user.name}
                    checked={p.users.includes(user.uid)}
                    disabled={busy}
                    onCheckedChange={() =>
                      update({ users: toggle(p.users, user.uid) })
                    }
                  />
                </div>
                <div className='bg-muted h-1.5 overflow-hidden rounded-full'>
                  <div
                    className='h-full bg-amber-500'
                    style={{
                      width: `${Math.min(100, (100 * user.strikes) / r.policy.threshold)}%`,
                    }}
                  />
                </div>
                {hold && (
                  <Button
                    size='sm'
                    variant='outline'
                    disabled={busy || hold.stage !== 'disabled'}
                    onClick={() =>
                      decide({
                        action: 'release',
                        uid: user.uid,
                        trace: hold.trace,
                      })
                    }
                  >
                    {hold.stage === 'disabled'
                      ? t('Enable user')
                      : t('Check service')}
                  </Button>
                )}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
