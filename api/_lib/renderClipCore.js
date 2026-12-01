// api/_lib/renderClipCore.js
//
// Shared core for the clip render pipeline. ONE implementation of "parse the
// editor doc → fetch + validate the source asset → render each channel + upload"
// so the SYNCHRONOUS endpoint and the ASYNC export worker never drift.
//
// Used by:
//   • api/editorial/render-clip.js          — sync render (post + ad-export flows)
//   • api/editorial/export-clip.js           — async orchestrator (fail-fast validate)
//   • api/editorial/export-clip-worker.js    — async worker (validate + render + upload)
//
// Split into two steps so the async path can validate up front (return a fast
// 202) and render later on a fresh function budget:
//   resolveClipRender({ ws, body }) → { ok, status?, error?, extra?, asset, params }
//       validates the request, fetches the workspace-scoped source asset, runs
//       the consent gate, resolves channels + clinician name + music, and
//       pre-computes caption words. Pure of the render itself.
//   runClipRender({ ws, asset, params }) → { renders, errors, elapsedMs }
//       the per-channel render + blob upload loop. This is the part that can run
//       for minutes; it MUST live behind a fresh 300s budget for heavy clips.
//
// resolveClipRender + runClipRender together reproduce render-clip.js's original
// behavior byte-for-byte (same status codes, same response fields).

import { put as blobPut } from '@vercel/blob'
import { renderPhotoChannel, CHANNEL_SPECS } from './brandRender.js'
import { renderVideoChannel, VIDEO_CHANNEL_SPECS } from './brandRenderVideo.js'
import { sliceWordsToWindow } from './karaokeCaptions.js'
import { resolveMusicTrack } from './musicLibrary.js'


import { supabaseRest } from './supabaseRest.js'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const DEFAULT_PHOTO_CHANNELS = ['linkedin_feed', 'instagram_reel_still', 'blog_hero']
const DEFAULT_VIDEO_CHANNELS = ['linkedin_video', 'instagram_reel', 'blog_hero_video']

const sb = (path, init = {}) => supabaseRest(path, init, { contentType: 'application/json', prefer: 'return=representation' })


/**
 * Validate the editor doc, fetch + gate the source asset, and resolve everything
 * the render needs. Returns a discriminated result so callers can map failures
 * to HTTP status codes (sync endpoint) or to a 'failed' render_status (worker).
 *
 * @param {Object} p
 * @param {Object} p.ws    resolved workspace row (must have .id)
 * @param {Object} p.body  the request body (renderBody from the editor)
 * @returns {Promise<
 *   | { ok: true, asset: Object, params: Object }
 *   | { ok: false, status: number, error: string, extra?: Object }
 * >}
 */
export async function resolveClipRender({ ws, body = {} }) {
  const assetId = String(body.assetId || '').trim()
  if (!assetId) return { ok: false, status: 400, error: 'assetId_required' }
  if (!UUID_RE.test(assetId)) return { ok: false, status: 400, error: 'invalid_assetId' }

  const captionText = String(body.captionText || '').slice(0, 500)
  const startSec = body.startSec != null ? Number(body.startSec) : undefined
  const durationSec = body.durationSec != null ? Number(body.durationSec) : undefined
  if (startSec !== undefined && !Number.isFinite(startSec)) return { ok: false, status: 400, error: 'startSec must be a number' }
  if (durationSec !== undefined && !Number.isFinite(durationSec)) return { ok: false, status: 400, error: 'durationSec must be a number' }
  const subtitles = body.subtitles !== undefined ? Boolean(body.subtitles) : undefined
  const VALID_OVERLAY_POSITIONS = ['top', 'center', 'bottom']
  const VALID_OVERLAY_SIZES = ['small', 'medium', 'large']
  const overlayPosition = VALID_OVERLAY_POSITIONS.includes(body.overlayPosition) ? body.overlayPosition : undefined
  const overlaySize = VALID_OVERLAY_SIZES.includes(body.overlaySize) ? body.overlaySize : undefined
  const captionAccent = typeof body.captionAccent === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.captionAccent) ? body.captionAccent : undefined
  const captionAnim = ['pop', 'fade'].includes(body.captionAnim) ? body.captionAnim : undefined
  const captionStyle = ['bold', 'word_box', 'accent_fill', 'glow', 'underline', 'pop'].includes(body.captionStyle) ? body.captionStyle : undefined
  // Edit-by-transcript cut ranges (clip-relative seconds). Sanitised to finite,
  // positive-length ranges; the renderer normalises/merges + caps to the clip.
  const cuts = Array.isArray(body.cuts)
    ? body.cuts
        .filter((c) => c && Number.isFinite(+c.start) && Number.isFinite(+c.end) && +c.end > +c.start)
        .slice(0, 200)
        .map((c) => ({ start: +c.start, end: +c.end }))
    : undefined
  // AI-colorist grade (canonical params). Clamped/normalized inside the renderer
  // (gradeToFfmpeg → normalizeGrade); a neutral or absent grade is a no-op.
  const grade = body.grade && typeof body.grade === 'object' && !Array.isArray(body.grade) ? body.grade : undefined
  // Static reframe (zoom/pan) + manual timed text overlays. Validated/clamped
  // inside the renderer (isNeutralReframe / normalizeOverlays); absent = no-op.
  const reframe = body.reframe && typeof body.reframe === 'object' && !Array.isArray(body.reframe) ? body.reframe : undefined
  const kenBurns = body.kenBurns && typeof body.kenBurns === 'object' && !Array.isArray(body.kenBurns)
    && ['push_in', 'pull_out', 'pan_left', 'pan_right'].includes(body.kenBurns.motion)
    ? { motion: body.kenBurns.motion, intensity: Math.max(0, Math.min(100, Number(body.kenBurns.intensity) || 50)) }
    : undefined
  const overlays = Array.isArray(body.overlays) && body.overlays.length ? body.overlays : undefined
  // Playback speed 0.5..2 (default 1 = no-op); clamped again in the renderer.
  const sp = Number(body.speed)
  const speed = Number.isFinite(sp) && sp >= 0.5 && sp <= 2 ? sp : undefined
  // Music bed (WS3.3): the client sends a trackId (+ mix options); the URL is
  // resolved HERE from the server-side library so the renderer never fetches an
  // arbitrary URL. An unknown/absent trackId → no music (byte-identical old path).
  let music
  if (body.music && typeof body.music === 'object' && !Array.isArray(body.music)) {
    // Resolve against the DB, scoped to this workspace (shared tracks + own only).
    const track = await resolveMusicTrack(String(body.music.trackId || ''), ws.id)
    if (track) {
      const vol = Number(body.music.volume)
      music = {
        url: track.url,
        volume: Number.isFinite(vol) && vol >= 0 && vol <= 1 ? vol : 0.22,
        duck: body.music.duck !== false,   // default ON
        fade: body.music.fade !== false,   // default ON
      }
    }
  }
  // Sound choice (Q, 2026-12-01): the editor sends sourceAudio:false for its
  // "Music" and "No sound" choices, so the recorded sound is left out of the
  // render. Absent / anything else = keep it (byte-identical old path).
  const sourceAudio = body.sourceAudio === false ? false : undefined
  // Edited-captions override: when the editor sends caption words explicitly (the
  // user fixed a word), use them verbatim (already window-relative, 0-based)
  // instead of slicing the source's transcript_words.
  const captionWordsOverride = Array.isArray(body.captionWords) && body.captionWords.length ? body.captionWords : undefined
  const requestedChannels = Array.isArray(body.channels) && body.channels.length
    ? body.channels.map((c) => String(c))
    : null  // resolved after we know asset kind

  // --- Fetch asset + clinician ---
  const assetRes = await sb(
    `media_assets?id=eq.${assetId}&workspace_id=eq.${ws.id}` +
      `&select=id,kind,blob_url,filename,staff_id,archived_at,consent_status,transcript_words`,
  )
  if (!assetRes.ok) return { ok: false, status: 500, error: 'db_error' }
  const assets = await assetRes.json()
  const asset = assets?.[0]
  if (!asset) return { ok: false, status: 404, error: 'asset_not_found' }
  if (asset.archived_at) return { ok: false, status: 404, error: 'asset_archived' }

  // Consent gate — block only unresolved/withdrawn consent.
  // Allowed consent vocabulary (media_assets CHECK): not_required | pending | obtained | revoked.
  if (asset.consent_status === 'pending' || asset.consent_status === 'revoked') {
    return { ok: false, status: 403, error: 'consent_not_granted' }
  }
  if (!asset.blob_url) return { ok: false, status: 500, error: 'asset_missing_blob_url' }

  const isVideo = asset.kind === 'video'
  const isPhoto = asset.kind === 'photo'
  if (!isVideo && !isPhoto) {
    return { ok: false, status: 415, error: 'unsupported_asset_kind' }
  }

  // Resolve channels + validate against the appropriate spec map for this kind.
  const specMap = isVideo ? VIDEO_CHANNEL_SPECS : CHANNEL_SPECS
  const defaultChannels = isVideo ? DEFAULT_VIDEO_CHANNELS : DEFAULT_PHOTO_CHANNELS
  const channels = requestedChannels ?? defaultChannels

  for (const c of channels) {
    if (!specMap[c]) {
      return { ok: false, status: 400, error: 'invalid_channel', extra: { channel: c, kind: asset.kind } }
    }
  }

  let staffName = ''
  if (asset.staff_id) {
    const cRes = await sb(`staff?id=eq.${asset.staff_id}&workspace_id=eq.${ws.id}&select=name`)
    if (cRes.ok) {
      const cRows = await cRes.json()
      staffName = cRows?.[0]?.name || ''
    }
  }

  // Persisted captions (migration 137): if the source was transcribed at
  // detection (media_assets.transcript_words), slice those words to THIS clip
  // window and hand them to the renderer — it then skips the per-render Whisper
  // pass entirely. An explicit captionWords override (the user fixed a word)
  // wins. Legacy assets (no words) fall back to live transcription in the
  // renderer. Computed once here (identical for every channel).
  const captionWords = captionWordsOverride
    || (isVideo && Array.isArray(asset.transcript_words) && asset.transcript_words.length
      ? sliceWordsToWindow(asset.transcript_words, startSec ?? 0, durationSec ?? 60)
      : null)

  const params = {
    captionText, staffName, channels, isVideo, isPhoto,
    startSec, durationSec, subtitles, overlayPosition, overlaySize,
    captionAccent, captionAnim, captionStyle, cuts, grade, reframe, kenBurns,
    overlays, speed, music, captionWords, sourceAudio,
  }

  return { ok: true, asset, params }
}

/**
 * Render each resolved channel and upload it. This is the slow part; callers
 * that can run for minutes (heavy 4K/karaoke clips) MUST wrap it in a fresh
 * function budget. Never throws for a single-channel failure — collects them in
 * `errors` (matching the original render-clip.js contract).
 *
 * @param {Object} p
 * @param {Object} p.ws     resolved workspace row
 * @param {Object} p.asset  the source media_assets row from resolveClipRender
 * @param {Object} p.params the resolved params from resolveClipRender
 * @returns {Promise<{ renders: Object[], errors: Object[], elapsedMs: number }>}
 */
/**
 * Caption position is per-CHANNEL, not per-call.
 *
 * Each video channel carries its own `spec.captionPos`, but renderVideoChannel
 * resolves `overlayPosition ?? spec.captionPos` — so a single string forces ONE
 * position onto every channel in a multi-aspect render, defeating the per-aspect
 * default. That matters now that one call can bake 9:16 AND 4:5 from the same
 * recipe: a 4:5 carousel re-bake needs its own placement (measured 2026-07-29 —
 * captions at the wrong edge in 4:5 either land on the subject's face or stack
 * on top of the brand band).
 *
 * Accepts either shape:
 *   - string  → applied to every channel (legacy single-channel behavior, byte-identical)
 *   - object  → keyed by channel; an unlisted channel returns undefined, which
 *               makes renderVideoChannel fall back to that channel's own
 *               spec.captionPos — the sane per-aspect default.
 *
 * @param {string|Object|undefined} overlayPosition
 * @param {string} channel
 * @returns {string|undefined}
 */
export function resolveChannelOverlayPosition(overlayPosition, channel) {
  if (overlayPosition && typeof overlayPosition === 'object') return overlayPosition[channel]
  return overlayPosition
}

/**
 * The edit-specific options renderVideoChannel takes, from resolveClipRender's
 * params. One list shared by runClipRender and the ad export
 * (api/ads/render-video.js), so a reel and an ad cut from the same edit get the
 * same sound, subtitles, overlays and grade. Unset options are omitted so the
 * renderer's own defaults apply.
 *
 * @param {Object} params  resolveClipRender's params
 * @param {string} channel the video channel being rendered
 * @returns {Object}
 */
export function videoRenderOptions(params, channel) {
  const {
    startSec, durationSec, subtitles, overlayPosition, overlaySize,
    captionAccent, captionAnim, captionStyle, cuts, grade, reframe, kenBurns,
    overlays, speed, music, captionWords, sourceAudio,
  } = params
  const chOverlayPosition = resolveChannelOverlayPosition(overlayPosition, channel)
  return {
    ...(startSec !== undefined ? { startSec } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(subtitles !== undefined ? { subtitles } : {}),
    ...(chOverlayPosition !== undefined ? { overlayPosition: chOverlayPosition } : {}),
    ...(overlaySize !== undefined ? { overlaySize } : {}),
    ...(captionAccent !== undefined ? { captionAccent } : {}),
    ...(captionAnim !== undefined ? { captionAnim } : {}),
    ...(captionStyle !== undefined ? { captionStyle } : {}),
    ...(cuts && cuts.length ? { cuts } : {}),
    ...(captionWords && captionWords.length ? { captionWords } : {}),
    ...(grade ? { grade } : {}),
    ...(reframe ? { reframe } : {}),
    ...(kenBurns ? { kenBurns } : {}),
    ...(overlays ? { overlays } : {}),
    ...(speed ? { speed } : {}),
    ...(music ? { music } : {}),
    ...(sourceAudio === false ? { sourceAudio: false } : {}),
  }
}

export async function runClipRender({ ws, asset, params }) {
  const { captionText, staffName, channels, isPhoto } = params

  const renders = []
  const errors = []
  const renderStartedAt = Date.now()

  for (const channel of channels) {
    try {
      const safeFilename = (asset.filename || 'render')
        .replace(/[^\w.-]/g, '_')
        .replace(/\.\w+$/, '')

      if (isPhoto) {
        const { buffer, width, height } = await renderPhotoChannel({
          photoUrl: asset.blob_url,
          channel,
          captionText,
          workspace: ws,
          staffName,
        })
        // Use ws.id (immutable) not ws.slug (mutable) for blob namespacing.
        const pathname = `media/renders/${ws.id}/${asset.id}/${channel}-${safeFilename}.jpg`
        const blob = await blobPut(pathname, buffer, {
          access: 'public',
          contentType: 'image/jpeg',
          addRandomSuffix: false,
          allowOverwrite: true,
        })
        renders.push({ channel, blobUrl: blob.url, width, height, sizeBytes: buffer.length })

      } else {
        // Video — ffmpeg pipeline with karaoke captions + brand overlay
        const { buffer, width, height, hadSubtitles } = await renderVideoChannel({
          videoUrl: asset.blob_url,
          channel,
          captionText,
          workspace: ws,
          staffName,
          ...videoRenderOptions(params, channel),
        })
        // Use ws.id (immutable) not ws.slug (mutable) for blob namespacing.
        const pathname = `media/renders/${ws.id}/${asset.id}/${channel}-${safeFilename}.mp4`
        const blob = await blobPut(pathname, buffer, {
          access: 'public',
          contentType: 'video/mp4',
          addRandomSuffix: false,
          allowOverwrite: true,
        })
        renders.push({ channel, blobUrl: blob.url, width, height, sizeBytes: buffer.length, hadSubtitles })
      }

    } catch (e) {
      console.error(`[renderClipCore] channel ${channel} failed:`, e?.stack || e?.message || e)
      errors.push({ channel, error: e?.message || 'unknown' })
    }
  }

  return { renders, errors, elapsedMs: Date.now() - renderStartedAt }
}
