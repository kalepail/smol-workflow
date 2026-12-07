import { normalizeBase64UrlId } from '../passkey'

export function parseAndroidOrigins(hashes?: string): string[] {
	const list = hashes?.trim()
	if (!list) return []

	const origins = new Set<string>()
	for (const entry of list.split(',')) {
		const hash = entry.trim()
		if (!/^[A-Za-z0-9_-]{43}$/.test(hash) || normalizeBase64UrlId(hash)?.buffer.length !== 32) {
			throw new Error('ANDROID_APK_KEY_HASHES must contain canonical base64url SHA-256 digests')
		}
		origins.add(`android:apk-key-hash:${hash}`)
	}
	return [...origins]
}
