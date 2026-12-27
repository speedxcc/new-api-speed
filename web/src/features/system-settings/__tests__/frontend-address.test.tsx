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
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'

import { api } from '@/lib/api'

import { SettingsPageProvider } from '../components/settings-page-context'
import { SystemInfoSection } from '../general/system-info-section'

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  useBlocker: () => ({ status: 'idle' }),
}))

test('saving and clearing the reset link origin leaves the API address unchanged', async () => {
  const put = vi
    .spyOn(api, 'put')
    .mockResolvedValue({ data: { success: true } })
  const user = userEvent.setup()
  const actions = document.createElement('div')
  const client = new QueryClient()
  const section = (address: string) => (
    <QueryClientProvider client={client}>
      <SettingsPageProvider actionsContainer={actions}>
        <SystemInfoSection
          defaultValues={{
            SystemName: 'Example',
            ServerAddress: 'https://api.example.com',
            FrontendAddress: address,
            TaskPublicAddress: '',
            general_setting: { docs_link: '' },
            legal: {},
          }}
        />
      </SettingsPageProvider>
    </QueryClientProvider>
  )
  const { rerender } = render(section(''))
  const field = screen.getByRole('textbox', { name: 'Frontend Address' })
  const save = within(actions).getByRole('button', { name: 'Save Changes' })
  await user.type(field, 'http://www.example.com')
  await user.click(save)
  await waitFor(() => expect(field).toHaveAttribute('aria-invalid', 'true'))
  expect(put).not.toHaveBeenCalled()

  await user.clear(field)
  await user.type(field, 'https://www.example.com/')
  await user.click(save)
  await waitFor(() =>
    expect(put).toHaveBeenCalledWith('/api/option/', {
      key: 'FrontendAddress',
      value: 'https://www.example.com',
    })
  )
  rerender(section('https://www.example.com'))
  await waitFor(() => expect(field).toHaveValue('https://www.example.com'))
  await user.clear(field)
  await user.click(save)
  await waitFor(() =>
    expect(put).toHaveBeenLastCalledWith('/api/option/', {
      key: 'FrontendAddress',
      value: '',
    })
  )
  expect(put).toHaveBeenCalledTimes(2)
  expect(screen.getByLabelText('Server Address')).toHaveValue(
    'https://api.example.com'
  )
})
