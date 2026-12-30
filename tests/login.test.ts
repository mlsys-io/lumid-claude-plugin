import { describe, expect, test } from 'claude-code/testing'
import { parseAnswer, parseAsk } from '../hooks/lib/login'

const BASE = 'https://lum.id'
const ok = { device_code: 'a'.repeat(64), user_code: 'BCDF-GHJK', verify_url: `${BASE}/studio/account/connect/claude-code?code=BCDF-GHJK`, interval: 3, expires_in: 600 }

describe('signing in', () => {
  test('only the agreed answer is shown to the person', () => {
    expect(parseAsk({ data: ok }, BASE)).toEqual({ deviceCode: ok.device_code, code: 'BCDF-GHJK', url: ok.verify_url, everySec: 3, endsInSec: 600 })
    for (const bad of [
      { verify_url: 'https://evil.example/?code=BCDF-GHJK' }, { verify_url: `${ok.verify_url}&x=1` }, { user_code: 'BCDF-GHJK\u001b[2J' }, { user_code: 'bcdf-ghjk' },
      { device_code: 'short' }, { device_code: 1 },
    ]) expect(parseAsk({ data: { ...ok, ...bad } }, BASE)).toBeNull()
    for (const v of [null, {}, { data: null }, 'x']) expect(parseAsk(v, BASE)).toBeNull()
    expect(parseAsk({ data: { ...ok, interval: 0, expires_in: 1e9 } }, BASE)).toMatchObject({ everySec: 2, endsInSec: 900 })
  })
  test('what the terminal is told', () => {
    const token = 'lm_pat_live_' + '0'.repeat(64)
    expect(parseAnswer(200, { data: { state: 'approved', token } })).toEqual({ state: 'approved', token })
    expect(parseAnswer(200, { data: { state: 'approved', token: 'x\npassword=y' } })).toEqual({ state: 'unknown' })
    expect(parseAnswer(200, { data: { state: 'approved' } })).toEqual({ state: 'unknown' })
    expect(parseAnswer(200, { data: { state: 'pending' } })).toEqual({ state: 'pending' })
    expect(parseAnswer(200, { data: { state: 'denied' } })).toEqual({ state: 'denied' })
    expect(parseAnswer(404, null)).toEqual({ state: 'gone' })
    expect(parseAnswer(403, null)).toEqual({ state: 'refused' })
    expect(parseAnswer(503, null)).toEqual({ state: 'unknown' })
  })
})
