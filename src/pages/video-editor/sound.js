// The clip editor's Sound choice (Q, 2026-12-01): one of three, picked in the
// Sound tab.
//   original — the sound recorded with the video (default, the old behaviour)
//   music    — a library track plays INSTEAD of the recorded sound
//   none     — silent
// Subtitles are independent of this choice; they live in the Subtitles tab.
// Reels and "Export as ad" both render from the same edit, so both follow it.
//
// Lives in the `music` editor state (and its saved draft) so autosave, undo and
// draft restore carry it with no extra plumbing. Drafts saved before this have
// no `sound` field and read as 'original'. (Music mixed UNDER the voice is gone:
// 0 of 54 saved drafts across every workspace had ever used it, 2026-12-01.)

export const SOUND_CHOICES = /** @type {const} */ (['original', 'music', 'none'])

export const DEFAULT_MUSIC = { sound: 'original', trackId: null, volume: 0.22, fade: true }

/**
 * @param {any} m  editor music state or a saved draft's `music`
 * @returns {{ sound: 'original'|'music'|'none', trackId: string|null, volume: number, fade: boolean }}
 */
export function normalizeMusic(m) {
  if (!m || typeof m !== 'object') return { ...DEFAULT_MUSIC }
  const sound = SOUND_CHOICES.includes(m.sound) ? m.sound : 'original'
  return { ...DEFAULT_MUSIC, ...m, sound }
}

/**
 * The render-body fields for the Sound choice. Original sends nothing (the
 * server's old path, byte-identical). Music and No sound send sourceAudio:false
 * so the recorded sound is left out; Music adds the track when one is picked.
 *
 * @param {any} music
 * @returns {{ sourceAudio?: false, music?: { trackId: string, volume: number, fade: boolean } }}
 */
export function soundRenderFields(music) {
  const m = normalizeMusic(music)
  if (m.sound === 'original') return {}
  return {
    sourceAudio: false,
    ...(m.sound === 'music' && m.trackId
      ? { music: { trackId: m.trackId, volume: m.volume, fade: m.fade } }
      : {}),
  }
}

/** The editor preview plays muted unless the recorded sound is the choice. */
export const previewMuted = (music) => normalizeMusic(music).sound !== 'original'
