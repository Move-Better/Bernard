import { describe, it, expect } from 'vitest'
import { DEFAULT_MUSIC, normalizeMusic, soundRenderFields, previewMuted } from '../../src/pages/video-editor/sound.js'
import { videoRenderOptions } from '../../api/_lib/renderClipCore.js'

// The clip editor's Sound choice (Q, 2026-12-01): Original audio / Music / No
// sound. The editor turns it into render-body fields; renderClipCore turns
// those into renderVideoChannel options for BOTH a reel render and the ad
// export (api/ads/render-video.js). Subtitles are independent of it.

describe('editor sound choice → render body', () => {
  it('Original audio sends nothing, so the server keeps its old path', () => {
    expect(soundRenderFields(DEFAULT_MUSIC)).toEqual({})
    expect(soundRenderFields({ ...DEFAULT_MUSIC, trackId: 't1' })).toEqual({})
  })

  it('No sound leaves the recorded sound out and sends no music', () => {
    expect(soundRenderFields({ ...DEFAULT_MUSIC, sound: 'none', trackId: 't1' })).toEqual({ sourceAudio: false })
  })

  it('Music replaces the recorded sound with the picked track', () => {
    expect(soundRenderFields({ sound: 'music', trackId: 't1', volume: 0.3, fade: false }))
      .toEqual({ sourceAudio: false, music: { trackId: 't1', volume: 0.3, fade: false } })
  })

  it('Music with no track picked yet exports silent, never with the recorded sound', () => {
    expect(soundRenderFields({ ...DEFAULT_MUSIC, sound: 'music' })).toEqual({ sourceAudio: false })
  })

  it('a draft saved before the Sound tab reads as Original audio', () => {
    expect(normalizeMusic({ trackId: null, volume: 0.22, duck: true, fade: true }).sound).toBe('original')
    expect(normalizeMusic(undefined)).toEqual(DEFAULT_MUSIC)
    expect(normalizeMusic({ sound: 'loud' }).sound).toBe('original')
  })

  it('the preview is muted for Music and No sound only', () => {
    expect(previewMuted(DEFAULT_MUSIC)).toBe(false)
    expect(previewMuted({ sound: 'music' })).toBe(true)
    expect(previewMuted({ sound: 'none' })).toBe(true)
  })
})

describe('render options shared by reels and ads', () => {
  const base = { startSec: 2, durationSec: 10, subtitles: false, overlays: [{ role: 'title', text: 'x' }] }

  it('carries sourceAudio:false through to the renderer', () => {
    expect(videoRenderOptions({ ...base, sourceAudio: false }, 'instagram_reel')).toMatchObject({ sourceAudio: false })
  })

  it('omits sourceAudio when the recorded sound is kept', () => {
    expect(videoRenderOptions(base, 'instagram_reel')).not.toHaveProperty('sourceAudio')
  })

  it('keeps the subtitles setting and text overlays (what an ad used to drop)', () => {
    const opts = videoRenderOptions({ ...base, sourceAudio: false }, 'linkedin_video')
    expect(opts.subtitles).toBe(false)
    expect(opts.overlays).toEqual(base.overlays)
    expect(opts.startSec).toBe(2)
    expect(opts.durationSec).toBe(10)
  })
})
