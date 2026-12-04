// Use the generated Env type which is augmented in types/env.d.ts
// The augmentation adds secrets not in wrangler.jsonc
export type Bindings = Env

export type Variables = {
	jwtPayload?: JWTPayload
	nativeSession?: { sid: string; address: string; keyId: string; username: string; expiresAt: string }
	native?: boolean
}

export type JWTPayload = {
	sub: string
	key: string
	usr: string
	exp: number
}

export type HonoEnv = {
	Bindings: Bindings
	Variables: Variables
}

export type SmolKVData = {
	lyrics?: {
		style?: string[]
	}
}
