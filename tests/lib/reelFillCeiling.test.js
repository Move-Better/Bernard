import { describe, it, expect, vi, afterEach } from 'vitest'
import { fillReelSlots } from '../../api/_lib/reelFactory.js'

// A reel is one OF the week's Instagram posts: a week already holding the
// Instagram target must get no reel, even with the reel target unmet.
const ws = {
  id: 'ws-1',
  video_pipeline_enabled: true,
  cadence_policy: {
    channels: { instagram: { enabled: true, target_per_week: 2 } },
    formats: { reel: { target_per_week: 1 } },
  },
}
const atom = (platform) => ({ id: platform, platform, format: 'post', scheduled_at: null })

function stubWeek(atoms) {
  const urls = []
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    urls.push(String(url))
    const body = String(url).includes('plan_week=') ? atoms : []
    return { ok: true, status: 200, json: async () => body, text: async () => '' }
  }))
  return urls
}
const lookedForClips = (urls) => urls.some((u) => u.includes('video_segments'))

afterEach(() => vi.unstubAllGlobals())

describe('fillReelSlots — Instagram ceiling', () => {
  it('does not add a reel to a week already full of posts', async () => {
    const urls = stubWeek([atom('instagram'), atom('instagram')])
    const out = await fillReelSlots({ ws, weekMonday: '2026-12-07' })
    expect(out).toMatchObject({ rendered: 0, shortfall: 0 })
    expect(lookedForClips(urls)).toBe(false)
  })

  it('still looks for a clip when Instagram has room', async () => {
    // The other platform's atoms must not count against Instagram.
    const urls = stubWeek([atom('instagram'), atom('facebook'), atom('linkedin')])
    const out = await fillReelSlots({ ws, weekMonday: '2026-12-07' })
    expect(out.shortfall).toBe(1)
    expect(lookedForClips(urls)).toBe(true)
  })
})
