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
import { ListFilter, RefreshCw } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'

import {
  change,
  getKeywords,
  parseKeywords,
  riskKey,
  type Keywords,
} from './api'

const key = [...riskKey, 'keywords'] as const
export function NativeKeywords({ active }: { active: boolean }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [draft, setDraft] = useState<{ base: Keywords; text: string } | null>(
    null
  )
  const [confirm, setConfirm] = useState(false)
  const q = useQuery({
    queryKey: key,
    queryFn: getKeywords,
    enabled: active,
    retry: false,
    refetchInterval: active ? 30000 : false,
    gcTime: 0,
  })
  const save = useMutation({
    mutationFn: (body: Pick<Keywords, 'words' | 'revision'>) =>
      change<Keywords>('keywords', body),
    retry: false,
    onSuccess: async (data) => {
      await qc.cancelQueries({ queryKey: key })
      qc.setQueryData(key, data)
      setDraft(null)
      void qc.invalidateQueries({ queryKey: riskKey, exact: true })
      toast.success(t('Operation successful'))
    },
    onError: (err) => {
      toast.error(
        err.message === 'stale_policy'
          ? t('Configuration changed. Reload before saving.')
          : t('Save unconfirmed. Refresh and check Sub2API.')
      )
      void q.refetch()
    },
    onSettled: () => setConfirm(false),
  })
  const base = draft?.base ?? q.data
  const text = draft?.text ?? base?.words.join('\n') ?? ''
  const { words, invalid } = useMemo(() => parseKeywords(text), [text])
  if (!active) return null
  if (!q.data || !base) {
    return q.isError ? (
      <ErrorState
        title={t('Cannot read Sub2API keywords')}
        onRetry={() => void q.refetch()}
      />
    ) : (
      <LoadingState />
    )
  }
  const stale = q.data.revision !== base.revision
  const previous = new Set(base.words)
  const next = new Set(words)
  const added = words.filter((w) => !previous.has(w))
  const removed = base.words.filter((w) => !next.has(w))
  const dirty = words.join('\n') !== base.words.join('\n')
  const locked = q.data.autoBan || q.isError || save.isPending
  const canSave = dirty && !stale && !invalid && !locked && !q.isFetching
  let warning = ''
  if (q.isError) warning = t('Cannot read Sub2API keywords')
  else if (q.data.autoBan) {
    warning = t('Shared account auto-ban is enabled. Editing is locked.')
  } else if (stale) warning = t('Configuration changed. Reload before saving.')
  else if (invalid) warning = t('Remove duplicates and check keyword limits.')
  let status = q.data.words.length ? t('Pre-block') : t('Empty list')
  if (!q.data.enabled) status = t('Keyword blocking inactive')
  return (
    <div className='grid gap-4 lg:grid-cols-[1.5fr_1fr]'>
      <div className='bg-card min-w-0 space-y-4 rounded-xl border p-5'>
        <div className='flex flex-wrap items-center gap-2'>
          <ListFilter className='size-4' />
          <label className='font-semibold' htmlFor='native-words'>
            {t('Sub2API keywords')}
          </label>
          <Badge variant='secondary'>{words.length} / 10000</Badge>
          <Button
            variant='ghost'
            size='sm'
            className='ms-auto'
            disabled={save.isPending || q.isFetching}
            onClick={() => void q.refetch()}
          >
            <RefreshCw className={q.isFetching ? 'animate-spin' : ''} />
            {t('Sync from Sub2API')}
          </Button>
        </div>
        <p className='text-muted-foreground text-xs leading-5'>
          {t(
            'One keyword per line, up to 200 characters. Matching ignores case. Blank lines are skipped.'
          )}
        </p>
        <Textarea
          id='native-words'
          className='field-sizing-fixed h-56 resize-y font-mono text-sm leading-6'
          value={text}
          spellCheck={false}
          readOnly={locked}
          aria-invalid={invalid}
          onChange={(e) => setDraft({ base, text: e.target.value })}
        />
        {warning && (
          <p role='alert' className='text-destructive'>
            {warning}
          </p>
        )}
        <div className='flex flex-wrap items-center gap-2'>
          <span className='text-muted-foreground me-auto text-xs'>
            {t('Saved in Sub2API only. Guard is unchanged.')}
          </span>
          <Button
            size='sm'
            variant='outline'
            disabled={!draft || save.isPending}
            onClick={() => setDraft(null)}
          >
            {t('Discard changes')}
          </Button>
          <Button
            size='sm'
            disabled={!canSave}
            onClick={() => setConfirm(true)}
          >
            {t('Save keywords')}
          </Button>
        </div>
      </div>
      <div className='min-w-0 space-y-4'>
        <div className='bg-card space-y-3 rounded-xl border p-5'>
          <div className='flex flex-wrap items-center justify-between gap-2'>
            <h3 className='font-semibold'>{t('Sub2API configuration')}</h3>
            <Badge
              variant={
                q.data.enabled && q.data.words.length ? 'default' : 'secondary'
              }
            >
              {status}
            </Badge>
          </div>
          <div className='flex flex-wrap gap-2 text-xs'>
            <Badge variant='outline'>
              {
                {
                  keyword_only: t('Keywords only'),
                  keyword_and_api: t('Keywords and API'),
                  api_only: t('API only'),
                }[q.data.mode]
              }
            </Badge>
            <Badge variant='outline'>
              {q.data.allGroups ? t('All groups') : t('Selected groups')}
            </Badge>
          </div>
          <p className='text-muted-foreground text-xs leading-5'>
            {t(
              'Sub2API applies its own scope. This list is shared across matching requests.'
            )}
          </p>
        </div>
        <div className='bg-card space-y-3 rounded-xl border p-5'>
          <h3 className='font-semibold'>{t('Changes')}</h3>
          {(
            [
              [t('Added'), added],
              [t('Removed'), removed],
            ] as const
          ).map(([label, list]) => (
            <div key={label} className='flex flex-wrap items-center gap-2'>
              <span className='text-muted-foreground text-xs'>
                {label} · {list.length}
              </span>
              {[...new Set(list.slice(0, 5))].map((word) => (
                <span
                  key={word}
                  className='bg-muted max-w-full rounded-md px-2 py-1 text-xs break-all'
                >
                  {word}
                </span>
              ))}
              {list.length > 5 && <span>…</span>}
            </div>
          ))}
        </div>
      </div>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        disabled={!canSave}
        isLoading={save.isPending}
        title={t('Save keywords')}
        confirmText={t('Save keywords')}
        destructive={removed.length > 0}
        desc={
          words.length
            ? t(
                'Replace the Sub2API list with {{total}} keywords? Added {{added}}, removed {{removed}}.',
                {
                  total: words.length,
                  added: added.length,
                  removed: removed.length,
                }
              )
            : t(
                'Clear all Sub2API keywords? Native keyword blocking will stop.'
              )
        }
        handleConfirm={() => {
          if (canSave) save.mutate({ words, revision: base.revision })
        }}
      />
    </div>
  )
}
