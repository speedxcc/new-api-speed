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

import { type Report, type Policy, draft, valid } from '../api'
import { Editor } from '../editor'
import { Events } from '../events'
import { Suspensions } from '../suspensions'

const policy: Policy = {
  enabled: true,
  version: 1,
  threshold: 3,
  hours: 24,
  users: [15],
}
const report: Report = {
  policy,
  heartbeat: 1,
  now: 100,
  channels: [5],
  targets: [{ uid: 15, name: 'riskcase', strikes: 0 }],
  actions: [],
  stats: { total: 0, users: 0 },
  holds: [],
  events: [],
}
afterEach(() => vi.restoreAllMocks())
function Form() {
  const [p, set] = useState(policy)
  return (
    <Editor
      policy={p}
      set={set}
      report={report}
      busy={false}
      decide={() => {}}
    />
  )
}
function mount() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Form />
    </QueryClientProvider>
  )
  return userEvent.setup()
}
test('removing the last target requires review mode', async () => {
  const user = mount()
  await user.click(screen.getByRole('switch', { name: 'riskcase · #15' }))
  expect(screen.getByRole('alert')).toBeVisible()
  await user.click(screen.getByRole('switch', { name: 'Automatic suspension' }))
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})
test('invalid policy bounds prevent submission', () => {
  expect(valid(policy)).toBe(true)
  for (const patch of [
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
    source: 'native',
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

test('drafting a legacy policy keeps graduated penalties off and preserves its version', () => {
  const legacy = { ...policy, version: 7, threshold: 2 }
  const result = draft({
    ...legacy,
    groups: [],
    phrases: ['retired'],
  } as Policy)
  expect(result).toEqual({
    ...legacy,
    scope: 'selected',
    exemptUsers: [],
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

test('all regular users need no targets and exemptions require unique positive IDs', async () => {
  const all = { ...policy, scope: 'all' as const, users: [] }
  expect(valid(all)).toBe(true)
  for (const exemptUsers of [
    [0],
    [-1],
    [1.5],
    [4, 4],
    [2 ** 53],
    Array.from({ length: 501 }, (_, i) => i + 1),
  ]) {
    expect(valid({ ...all, exemptUsers })).toBe(false)
  }
  const user = mount()
  await user.click(screen.getByRole('switch', { name: 'All regular users' }))
  expect(
    screen.queryByRole('switch', { name: /riskcase/ })
  ).not.toBeInTheDocument()
  const input = screen.getByLabelText('Exempt user IDs')
  const add = screen.getByRole('button', { name: 'Add' })
  await user.type(input, '15')
  await user.click(add)
  await user.type(input, '15')
  expect(add).toBeDisabled()
  await user.click(screen.getByRole('button', { name: /#15 · Remove/ }))
  expect(add).toBeEnabled()
})
test('an exemption disables new bans even in all-user mode', () => {
  render(
    <Suspensions
      r={{
        ...report,
        policy: { ...policy, scope: 'all', users: [], exemptUsers: [15] },
      }}
      busy={false}
      decide={() => {}}
    />
  )
  expect(screen.getByRole('button', { name: 'Disable user' })).toBeDisabled()
})
