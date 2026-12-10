import { verifyAuthenticationResponse, type AuthenticationResponseJSON } from '@simplewebauthn/server'
import { HTTPException } from 'hono/http-exception'
import { AUTH_ORIGIN, AUTH_RP_ID } from './auth-challenges'

export async function verifyStoredPasskey(
	keyId: string, publicKey: string, rawResponse: unknown, challenge: string, expectedOrigins: string[] = [AUTH_ORIGIN],
	expectedRPID: string | string[] = AUTH_RP_ID,
) {
	const response = rawResponse as AuthenticationResponseJSON | null
	try {
		if (response?.id === keyId && response.rawId === keyId) {
			const result = await verifyAuthenticationResponse({
				response, expectedChallenge: challenge, expectedOrigin: expectedOrigins, expectedRPID,
				requireUserVerification: true,
				// Synced passkeys can use a zero counter. The server challenge prevents replay.
				credential: { id: keyId, publicKey: Buffer.from(publicKey, 'base64url'), counter: 0 },
			})
			if (result.verified) return
		}
	} catch {
		// Use one error for invalid assertions.
	}
	throw new HTTPException(400, { message: 'Could not verify passkey' })
}
