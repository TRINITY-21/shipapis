// dayLabel names the day under each uptime bar ("Dec 27"). The home and browse pages draw 90 bars for
// every API, about 95,000 bars a page, and each bar formatted its date from scratch with
// toLocaleDateString: three quarters of those pages' CPU (about a second a page). There are only 90
// different days, so the labels are now made once per day and reused.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dayLabel } from '../../src/ui/lib/format'
import { getText } from '../helpers/app'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const direct = (now: Date, idx: number) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - (89 - idx) * 86400000).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })

describe('dayLabel', () => {
  it('gives the same label as formatting each day directly, for every bar', () => {
    vi.useFakeTimers()
    const now = new Date('2026-12-27T14:30:00Z')
    vi.setSystemTime(now)
    for (let idx = 0; idx < 90; idx++) expect(dayLabel(idx), `bar ${idx}`).toBe(direct(now, idx))
    expect(dayLabel(89)).toBe('Dec 27')
    expect(dayLabel(0)).toBe('Sep 29')
  })

  it('follows the calendar: after midnight UTC the newest bar is the new day', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-31T23:59:30Z'))
    expect(dayLabel(89)).toBe('Dec 31')
    vi.setSystemTime(new Date('2027-01-01T00:00:30Z'))
    expect(dayLabel(89)).toBe('Jan 1')
    expect(dayLabel(88)).toBe('Dec 31')
  })

  it('does not format a date again for every bar on a page', async () => {
    const spy = vi.spyOn(Date.prototype, 'toLocaleDateString')
    const { res, text } = await getText('/browse?facet=all')
    expect(res.status).toBe(200)
    const bars = (text.match(/data-tip="/g) ?? []).length
    expect(bars).toBeGreaterThan(2000) // many bars on the page…
    expect(spy.mock.calls.length).toBeLessThan(500) // …and not one date formatted for each
  })
})
