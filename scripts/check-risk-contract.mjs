// Runs over stdin inside the selected sf-risk image, on a temporary internal network.
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {startAdmin} from './admin.mjs'

const base = 'http://app:3000/api/'
const request = async (path, data, token) => {
  const res = await fetch(base + path, {
    method: data ? 'POST' : 'GET',
    headers: {'Content-Type': 'application/json', ...(token ? {Authorization: 'Bearer ' + token} : {})},
    body: data ? JSON.stringify(data) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  })
  const body = await res.json()
  if (!res.ok || !body.success) throw Error('Contract check failed: ' + path)
  return body.data
}

const marker = randomBytes(16).toString('hex')
const server = startAdmin({
  secret: process.env.SF_RISK_SECRET,
  host: '0.0.0.0',
  report: async () => ({marker}),
  warning: actor => actor === 1,
})
await once(server, 'listening')
try {
  for (let i = 0; ; i++) {
    try {
      await request('status')
      break
    } catch (error) {
      if (i >= 30) throw error
      await delay(500)
    }
  }
  const username = 'cicheck'
  const password = 'A1!' + randomBytes(16).toString('hex')
  await request('setup', {username, password, confirmPassword: password})
  const login = await request('user/login', {username, password})
  const token = login.access_token
  if ((await request('risk-center/report', null, token)).marker !== marker ||
      (await request('user/risk-warning', null, token)).warning !== true) {
    throw Error('Unexpected risk response or account identity')
  }
  console.log('New API and risk admin HTTP contract passed')
} finally {
  server.close()
  server.closeAllConnections()
}
