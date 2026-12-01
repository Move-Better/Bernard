import { describe, it, expect, vi } from 'vitest'

// resolveClipRender reads the editor's Sound choice from the request body. Both
// the reel render and the ad export (api/ads/render-video.js) go through it, so
// this is where sourceAudio:false enters the server. DB reads are stubbed.
vi.mock('../../api/_lib/supabaseRest.js', () => ({
  supabaseRest: vi.fn(async (path) => ({
    ok: true,
    json: async () => (String(path).startsWith('media_assets')
      ? [{ id: 'a', kind: 'video', blob_url: 'https://x/v.mp4', filename: 'v.mp4', staff_id: null, archived_at: null, consent_status: 'obtained', transcript_words: null }]
      : []),
  })),
}))
vi.mock('../../api/_lib/musicLibrary.js', () => ({
  resolveMusicTrack: vi.fn(async (id) => (id === 't1' ? { url: 'https://x/t1.mp3' } : null)),
}))

const { resolveClipRender, videoRenderOptions } = await import('../../api/_lib/renderClipCore.js')
const ws = { id: '11111111-1111-1111-1111-111111111111' }
const assetId = '22222222-2222-2222-2222-222222222222'

describe('resolveClipRender — Sound choice', () => {
  it('sourceAudio:false (Music / No sound) reaches the renderer options', async () => {
    const r = await resolveClipRender({ ws, body: { assetId, channels: ['instagram_reel'], sourceAudio: false } })
    expect(r.ok).toBe(true)
    expect(r.params.sourceAudio).toBe(false)
    expect(videoRenderOptions(r.params, 'instagram_reel').sourceAudio).toBe(false)
  })

  it('no sourceAudio (Original audio) keeps the recorded sound', async () => {
    const r = await resolveClipRender({ ws, body: { assetId, channels: ['instagram_reel'] } })
    expect(r.params.sourceAudio).toBeUndefined()
    expect(videoRenderOptions(r.params, 'instagram_reel')).not.toHaveProperty('sourceAudio')
  })

  it('anything but false is ignored, never silencing a clip by accident', async () => {
    const r = await resolveClipRender({ ws, body: { assetId, channels: ['instagram_reel'], sourceAudio: 'false' } })
    expect(r.params.sourceAudio).toBeUndefined()
  })

  it('Music sends the track and drops the recorded sound', async () => {
    const r = await resolveClipRender({ ws, body: { assetId, channels: ['instagram_reel'], sourceAudio: false, music: { trackId: 't1', volume: 0.3, fade: true } } })
    const opts = videoRenderOptions(r.params, 'instagram_reel')
    expect(opts.sourceAudio).toBe(false)
    expect(opts.music).toMatchObject({ url: 'https://x/t1.mp3', volume: 0.3, fade: true })
  })
})
