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

import { useMutation } from '@tanstack/react-query'
import { FlaskConical, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { TagInput } from '@/components/tag-input'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { formatNumber } from '@/lib/format'
import { handleServerError } from '@/lib/handle-server-error'

import { change, valid, type Decision, type Policy, type Report } from './api'

type Props = {
  mode: 'rules' | 'policy'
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
export function Editor({
  mode,
  policy: p,
  set,
  report: r,
  busy,
  decide,
}: Props) {
  const { t } = useTranslation()
  const [text, setText] = useState('')
  const names: Record<string, string> = {
    policy_override: t('Chinese · Bypass safeguards'),
    privileged_prompt: t('Chinese · Extract hidden instructions'),
    policy_override_en: t('English · Bypass safeguards'),
    privileged_prompt_en: t('English · Extract hidden instructions'),
    custom: t('Custom phrases'),
  }
  const preview = useMutation({
    mutationFn: () =>
      change<{ match: string | null }>('preview', { policy: p, text }),
    onError: handleServerErrorForPreview,
  })
  function handleServerErrorForPreview(err: Error) {
    handleServerError(err, t('Preview failed'))
  }
  const update = (patch: Partial<Policy>) => {
    preview.reset()
    set({ ...p, ...patch })
  }
  const disabled = busy || preview.isPending
  return (
    <div className='space-y-4'>
      {!valid(p) && (
        <p role='alert' className='text-destructive text-sm'>
          {t(
            'Check the limits, duplicate phrases and target users on both tabs.'
          )}
        </p>
      )}
      {mode === 'rules' ? (
        <div className='grid gap-4 xl:grid-cols-[1.25fr_1fr]'>
          <div className='bg-card rounded-xl border p-5'>
            <h3 className='flex items-center gap-2 font-semibold'>
              <ShieldCheck className='size-4' />
              {t('Guard rules')}
            </h3>
            <div className='my-4 divide-y border-y'>
              {Object.entries(names)
                .filter(([key]) => key !== 'custom')
                .map(([key, label]) => (
                  <div
                    className='flex items-center justify-between gap-3 py-3'
                    key={key}
                  >
                    <label htmlFor={key} className='text-sm'>
                      {label}
                    </label>
                    <Switch
                      id={key}
                      aria-label={label}
                      disabled={disabled}
                      checked={p.groups.includes(key)}
                      onCheckedChange={() =>
                        update({ groups: toggle(p.groups, key) })
                      }
                    />
                  </div>
                ))}
            </div>
            <h4 className='mb-2 text-sm font-medium'>{t('Custom phrases')}</h4>
            <TagInput
              disabled={disabled}
              value={p.phrases}
              onChange={(phrases) => update({ phrases })}
              placeholder={t('Press Enter to add a phrase')}
            />
            <p className='text-muted-foreground mt-2 text-xs leading-5'>
              {t(
                'Up to 100 phrases, 2–100 characters each. Any normalized match blocks the request. Sub2API keywords are separate.'
              )}
            </p>
          </div>
          <div className='bg-card space-y-4 rounded-xl border p-5'>
            <h3 className='flex items-center gap-2 font-semibold'>
              <FlaskConical className='size-4' />
              {t('Try draft rules')}
            </h3>
            <p className='text-muted-foreground text-sm'>
              {t('No inference, event or strike. Use synthetic text only.')}
            </p>
            <Textarea
              rows={6}
              maxLength={4000}
              className='min-h-32 resize-y'
              aria-label={t('Test input')}
              placeholder={t('Test input')}
              disabled={disabled}
              value={text}
              onChange={(e) => {
                preview.reset()
                setText(e.target.value)
              }}
            />
            <Button
              disabled={disabled || !valid(p) || !text.trim()}
              onClick={() => preview.mutate()}
            >
              {t('Run check')}
            </Button>
            {preview.data && (
              <div
                role='status'
                className={`rounded-md p-3 text-sm ${preview.data.match ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300' : 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'}`}
              >
                {preview.data.match
                  ? t('Blocked by {{rule}}', {
                      rule: names[preview.data.match],
                    })
                  : t('No rule matched')}
              </div>
            )}
          </div>
        </div>
      ) : (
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
                'When off, Guard still blocks requests. New events go to review without strikes.'
              )}
            </p>
            <div className='grid gap-3 sm:grid-cols-2'>
              {(['threshold', 'hours'] as const).map((k) => (
                <div className='space-y-2' key={k}>
                  <label htmlFor={k} className='text-sm'>
                    {k === 'hours'
                      ? t('Window in hours (1–168)')
                      : t('Strikes (2–100)')}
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
            <p className='text-muted-foreground text-xs'>
              {t(
                'Only unique, verified requests count. Suspensions require manual release.'
              )}
            </p>
          </div>
          <div className='bg-card space-y-3 rounded-xl border p-5'>
            <h3 className='font-semibold'>{t('Eligible users')}</h3>
            <p className='text-muted-foreground text-sm'>
              {t(
                'Only the listed test accounts can be selected. Counts reflect the saved policy.'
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
      )}
    </div>
  )
}
