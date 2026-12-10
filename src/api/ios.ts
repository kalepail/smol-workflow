import { Hono } from 'hono'
import type { HonoEnv } from '../types'
import { optionalNativeAuth, requireNativeAuth } from '../middleware/native-auth'
import { limitMixtapeWrite, limitSearch, limitUsernameChange } from '../utils/rate-limit'
import { getPendingSmols } from '../utils/pending-smols'
import iosAuth from './ios-auth'
import iosSafety from './ios-safety'
import { updateUsername } from './account'
import {
	createNativeGeneration, deleteSmol, getCreated, getGenerationReceipt, getLiked, getSmol, getSmols,
	retrySmol, swapSmol, setSmolVisibility,
} from './smols'
import { getArtistSmols } from './artists'
import { getPlaylist } from './playlists'
import { getSearch, getSimilar } from './search'
import { postNextRadio, postStartRadio } from './radio'
import { deleteLike, getLikes, setLike } from './likes'
import { getQuota } from './quota'
import { recordPlay } from './plays'
import {
	addMixtapeDraftTrack, checkMixtapeUniqueness, createMixtape, deleteMixtape, deleteMixtapeDraft,
	getMixtape, getMixtapeDraft, getMixtapes, getMyMixtapes, mergeMixtape, patchMixtape,
	patchMixtapeDraft, putMixtape, removeMixtapeDraftTrack, restoreMixtape,
} from './mixtapes'

const ios = new Hono<HonoEnv>()

// Public reads can be personalized by a valid native bearer and bypass the web shared cache.
ios.use('*', (c, next) => {
	c.set('native', true)
	return next()
})
ios.get('/config', (c) => c.json({
	minIosVersion: '26.1',
	minAppVersion: '1.0.0',
	android: { minSdk: 31, minAppVersion: '1.0.0' },
	providers: ['aisonggenerator', 'elevenlabs'],
	legal: { termsUrl: 'https://smol.xyz/terms', privacyUrl: 'https://smol.xyz/privacy', supportEmail: 'support@smol.xyz' },
}))
ios.route('/', iosAuth)
ios.route('/', iosSafety)
ios.patch('/account/username', requireNativeAuth, limitUsernameChange, updateUsername)

ios.get('/smols', optionalNativeAuth, getSmols)
ios.get('/smols/:id', optionalNativeAuth, getSmol)
ios.get('/search', optionalNativeAuth, limitSearch, getSearch)
ios.get('/search/:id/similar', optionalNativeAuth, limitSearch, getSimilar)
ios.post('/radio/:seedId', optionalNativeAuth, postStartRadio)
ios.post('/radio/:seedId/next', optionalNativeAuth, postNextRadio)
ios.get('/artists/:address/smols', optionalNativeAuth, getArtistSmols)
ios.get('/playlist/:title', optionalNativeAuth, getPlaylist)
ios.get('/created', requireNativeAuth, getCreated)
ios.get('/created/pending', requireNativeAuth, getPendingSmols)
ios.get('/liked', requireNativeAuth, getLiked)
ios.get('/likes', requireNativeAuth, getLikes)
ios.put('/likes/:id', requireNativeAuth, setLike)
ios.delete('/likes/:id', requireNativeAuth, deleteLike)
ios.get('/quota', requireNativeAuth, getQuota)
ios.post('/plays/:musicId', requireNativeAuth, recordPlay)

ios.get('/mixtapes', optionalNativeAuth, getMixtapes)
ios.get('/mixtapes/mine', requireNativeAuth, getMyMixtapes)
ios.get('/mixtapes/draft', requireNativeAuth, getMixtapeDraft)
ios.post('/mixtapes/draft/tracks', requireNativeAuth, addMixtapeDraftTrack)
ios.delete('/mixtapes/draft/tracks/:smolId', requireNativeAuth, removeMixtapeDraftTrack)
ios.patch('/mixtapes/draft', requireNativeAuth, patchMixtapeDraft)
ios.delete('/mixtapes/draft', requireNativeAuth, deleteMixtapeDraft)
ios.get('/mixtapes/:id', optionalNativeAuth, getMixtape)
ios.post('/mixtapes', requireNativeAuth, limitMixtapeWrite, createMixtape)
ios.post('/mixtapes/check-uniqueness', requireNativeAuth, checkMixtapeUniqueness)
ios.put('/mixtapes/:id', requireNativeAuth, limitMixtapeWrite, putMixtape)
ios.patch('/mixtapes/:id', requireNativeAuth, limitMixtapeWrite, patchMixtape)
ios.delete('/mixtapes/:id', requireNativeAuth, deleteMixtape)
ios.post('/mixtapes/:id/restore', requireNativeAuth, restoreMixtape)
ios.post('/mixtapes/:id/merge', requireNativeAuth, mergeMixtape)

ios.post('/generations', requireNativeAuth, createNativeGeneration)
ios.get('/generations/:key', requireNativeAuth, getGenerationReceipt)
ios.post('/generations/:id/retry', requireNativeAuth, async (c) => {
	const response = await retrySmol(c)
	if (!response.ok) return response
	return c.json({ smolId: await response.text() })
})
ios.put('/smols/:id', requireNativeAuth, setSmolVisibility)
ios.put('/smols/:smol_id/:song_id', requireNativeAuth, swapSmol)
ios.delete('/smols/:id', requireNativeAuth, deleteSmol)

export default ios
