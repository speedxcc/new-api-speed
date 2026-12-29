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

import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field'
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
  const [input, setInput] = useState('')
  const exempt = p.exemptUsers ?? []
  const id = Number(input)
  const canAdd =
    /^[1-9]\d*$/.test(input) &&
    Number.isSafeInteger(id) &&
    exempt.length < 500 &&
    !exempt.includes(id) &&
    !busy
  const all = p.scope === 'all'
  const canSelect = !all || r.targets.some((user) => user.selectable !== false)
  const update = (patch: Partial<Policy>) => {
    set({ ...p, ...patch })
  }
  const add = () => {
    if (!canAdd) return
    update({ exemptUsers: [...exempt, id] })
    setInput('')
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
          <div className='flex items-center justify-between gap-3'>
            <label
              className='font-semibold'
              htmlFor={canSelect ? 'risk-all' : undefined}
            >
              {t('All regular users')}
            </label>
            {canSelect && (
              <Switch
                id='risk-all'
                checked={all}
                disabled={busy}
                onCheckedChange={(checked) =>
                  update({ scope: checked ? 'all' : 'selected' })
                }
              />
            )}
          </div>
          <p className='text-muted-foreground text-sm'>
            {all
              ? t(
                  'New users are included automatically. Administrators are always exempt.'
                )
              : t(
                  'Only listed accounts are eligible. Counts reflect the saved policy.'
                )}
          </p>
          <Field>
            <FieldLabel htmlFor='risk-exempt'>
              {t('Exempt user IDs')}
            </FieldLabel>
            <div className='flex gap-2'>
              <Input
                id='risk-exempt'
                inputMode='numeric'
                aria-invalid={!!input && !busy && !canAdd}
                placeholder={t('User ID')}
                disabled={busy}
                value={input}
                onChange={(e) => setInput(e.target.value.trim())}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    add()
                  }
                }}
              />
              <Button
                type='button'
                variant='outline'
                disabled={!canAdd}
                onClick={add}
              >
                {t('Add')}
              </Button>
            </div>
            <FieldDescription>
              {t(
                'Add up to 500 unique IDs. Exemptions prevent new penalties. Existing suspensions keep their deadlines.'
              )}
            </FieldDescription>
            {exempt.length > 0 && (
              <div className='flex max-h-40 flex-wrap gap-2 overflow-auto'>
                {exempt.map((uid) => (
                  <Button
                    key={uid}
                    type='button'
                    size='sm'
                    variant='secondary'
                    disabled={busy}
                    onClick={() => update({ exemptUsers: toggle(exempt, uid) })}
                  >
                    #{uid} · {t('Remove')}
                  </Button>
                ))}
              </div>
            )}
          </Field>
          {r.targets.map((user) => {
            const selectable = !all && user.selectable !== false
            const hold = r.holds.find((h) => h.uid === user.uid)
            return (
              <div className='space-y-2 border-t pt-4' key={user.uid}>
                <div className='flex items-center gap-3'>
                  <label
                    className='grow text-sm font-medium'
                    htmlFor={selectable ? `user-${user.uid}` : undefined}
                  >
                    {user.name} · #{user.uid}
                  </label>
                  <span className='font-mono text-sm'>
                    {formatNumber(user.strikes)} /{' '}
                    {formatNumber(r.policy.threshold)}
                  </span>
                  {selectable && (
                    <Switch
                      id={`user-${user.uid}`}
                      aria-label={user.name}
                      checked={p.users.includes(user.uid)}
                      disabled={busy}
                      onCheckedChange={() =>
                        update({ users: toggle(p.users, user.uid) })
                      }
                    />
                  )}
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
