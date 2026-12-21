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

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, expect, test, vi } from 'vitest'

import { api } from '@/lib/api'

import { type Report, type Policy, draft, valid, parseKeywords } from '../api'
import { Editor } from '../editor'
import { Events } from '../events'
import { Suspensions } from '../suspensions'

const policy: Policy = {
  enabled: true,
  version: 1,
  groups: ['policy_override'],
  threshold: 3,
  hours: 24,
  users: [15],
  phrases: [],
}
const report: Report = {
  policy,
  heartbeat: 1,
  guardVersion: 1,
  now: 100,
  channels: [5],
  targets: [{ uid: 15, name: 'riskcase', strikes: 0 }],
  actions: [],
  stats: { total: 0, guard: 0, users: 0 },
  holds: [],
  events: [],
}
afterEach(() => vi.restoreAllMocks())
function Form({ mode }: { mode: 'rules' | 'policy' }) {
  const [p, set] = useState(policy)
  return (
    <Editor
      mode={mode}
      policy={p}
      set={set}
      report={report}
      busy={false}
      decide={() => {}}
    />
  )
}
function mount(mode: 'rules' | 'policy') {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Form mode={mode} />
    </QueryClientProvider>
  )
  return userEvent.setup()
}
test('empty preview is disabled and a new draft clears old results', async () => {
  vi.spyOn(api, 'request').mockResolvedValue({
    data: { success: true, data: { match: 'custom' } },
  })
  const user = mount('rules')
  const run = screen.getByRole('button', { name: 'Run check' })
  expect(run).toBeDisabled()
  await user.type(screen.getByRole('textbox', { name: 'Test input' }), 'test')
  await user.click(run)
  expect(await screen.findByRole('status')).toHaveTextContent('Custom phrases')
  await user.click(
    screen.getByRole('switch', { name: 'Chinese · Bypass safeguards' })
  )
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
})
test('removing the last target requires review mode', async () => {
  const user = mount('policy')
  await user.click(screen.getByRole('switch', { name: 'riskcase · #15' }))
  expect(screen.getByRole('alert')).toBeVisible()
  await user.click(screen.getByRole('switch', { name: 'Automatic suspension' }))
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})
test('duplicate normalized phrases, long input and invalid bounds prevent submission', () => {
  expect(valid(policy)).toBe(true)
  for (const patch of [
    { phrases: ['one', 'ＯＮＥ'] },
    { phrases: ['X'.repeat(101)] },
    { hours: 0 },
    { threshold: 1 },
    { hours: 169 },
    { threshold: 3.2 },
  ]) {
    expect(valid({ ...policy, ...patch })).toBe(false)
  }
})
test('search narrows results and non-target events never offer a ban', async () => {
  const user = userEvent.setup()
  const event = {
    trace: 'b'.repeat(32),
    source: 'guard',
    status: 'review',
    time: 100,
    model: 'small',
    front: 'request_name_123',
    uid: 12,
    token: 3,
    channel: 5,
  }
  render(
    <Events
      report={{ ...report, events: [event] }}
      busy={false}
      decide={() => {}}
    />
  )
  expect(
    screen.queryByRole('button', { name: 'Disable user' })
  ).not.toBeInTheDocument()
  await user.type(screen.getByRole('searchbox'), 'not-here')
  expect(await screen.findByText('No matching events')).toBeVisible()
})

test('native keywords handle pasted lists without Guard normalization', () => {
  expect(parseKeywords(' a b \r\n\nab\n')).toEqual({
    words: ['a b', 'ab'],
    invalid: false,
  })
  expect(parseKeywords('Foo\nfOO').invalid).toBe(true)
  expect(parseKeywords('🦊'.repeat(200)).invalid).toBe(false)
  expect(parseKeywords('X'.repeat(201)).invalid).toBe(true)
})

test('drafting a legacy policy keeps graduated penalties off and preserves its version', () => {
  const legacy = { ...policy, version: 7, threshold: 2 }
  const result = draft(legacy)
  expect(result).toEqual({
    ...legacy,
    tiered: false,
    temporaryAt: 2,
    minutes: 1440,
  })
  expect(valid(result)).toBe(true)
})

test('graduated penalties require ordered steps and a finite timeout', () => {
  const sample = { ...policy, tiered: true, temporaryAt: 2, minutes: 1440 }
  expect(valid(sample)).toBe(true)
  for (const patch of [
    { temporaryAt: 3 },
    { minutes: -1 },
    { minutes: 0 },
    { minutes: 525601 },
    { temporaryAt: 1 },
    { minutes: 2.5 },
  ]) {
    expect(valid({ ...sample, ...patch })).toBe(false)
  }
})
test('management uses the confirmed case reference and filters users', async () => {
  const user = userEvent.setup()
  const decide = vi.fn()
  const held = {
    uid: 15,
    stage: 'disabled',
    trace: 'hold-id',
    expires: 120,
    started: 60,
    note: 'example',
  }
  render(
    <Suspensions
      r={{ ...report, holds: [held] }}
      busy={false}
      decide={decide}
    />
  )
  await user.click(screen.getByRole('button', { name: 'Enable user' }))
  expect(decide).toHaveBeenCalledWith({
    action: 'release',
    trace: 'hold-id',
    uid: 15,
  })
  await user.type(screen.getByRole('textbox'), 'unrelated')
  expect(screen.queryByText('riskcase')).not.toBeInTheDocument()
})
