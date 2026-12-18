// Supabase-compatible error shape: { code, error_code, msg }

export class AuthError extends Error {
  constructor(public status: number, public errorCode: string, message: string) {
    super(message);
  }
}

/** Postgres unique violation on the users' email index (a race with another sign-up / change). */
export const isEmailTaken = (e: unknown) => (e as { code?: string; constraint?: string })?.code === '23505' && /email/.test(String((e as { constraint?: string }).constraint));

export const E = {
  noApiKey: () => new AuthError(401, 'no_api_key', 'No API key found in request'),
  badApiKey: () => new AuthError(401, 'bad_api_key', 'Invalid API key'),
  noAuth: () => new AuthError(401, 'no_authorization', 'This endpoint requires a valid Bearer token'),
  badJwt: () => new AuthError(401, 'bad_jwt', 'Invalid or expired token'),
  sessionGone: () => new AuthError(401, 'session_not_found', 'Session expired or revoked'),
  forbidden: () => new AuthError(403, 'not_admin', 'User not allowed'),
  validation: (msg: string) => new AuthError(400, 'validation_failed', msg),
  weakPassword: (min: number) => new AuthError(422, 'weak_password', `Password should be at least ${min} characters`),
  invalidCredentials: () => new AuthError(400, 'invalid_credentials', 'Invalid login credentials'),
  emailNotConfirmed: () => new AuthError(400, 'email_not_confirmed', 'Email not confirmed'),
  banned: () => new AuthError(400, 'user_banned', 'User is banned'),
  emailExists: () => new AuthError(422, 'email_exists', 'A user with this email address has already been registered'),
  userExists: () => new AuthError(422, 'user_already_exists', 'User already registered'),
  signupDisabled: () => new AuthError(422, 'signup_disabled', 'Signups not allowed'),
  rateLimited: () => new AuthError(429, 'over_request_rate_limit', 'Too many requests, please try again later'),
  refreshNotFound: () => new AuthError(400, 'refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found'),
  refreshReused: () => new AuthError(400, 'refresh_token_already_used', 'Invalid Refresh Token: Already Used'),
  otpExpired: () => new AuthError(403, 'otp_expired', 'Email link is invalid or has expired'),
  userNotFound: () => new AuthError(404, 'user_not_found', 'User not found'),
  badGrant: () => new AuthError(400, 'unsupported_grant_type', 'Unsupported grant type'),
  providerDisabled: (p: string) => new AuthError(400, 'provider_disabled', `Unsupported provider: ${p} is not enabled`),
  providerError: (p: string) => new AuthError(502, 'provider_error', `Could not complete sign-in with ${p}`),
  badIdToken: () => new AuthError(400, 'bad_oauth_callback', 'Invalid ID token'),
  badNonce: () => new AuthError(400, 'bad_oauth_callback', 'Nonce does not match'),
  badState: () => new AuthError(400, 'bad_oauth_state', 'OAuth state is invalid or expired'),
  badCodeVerifier: () => new AuthError(400, 'bad_code_verifier', 'Invalid code verifier or auth code'),
  otpDisabled: () => new AuthError(422, 'otp_disabled', 'Signups not allowed for otp'),
  mfaNotFound: () => new AuthError(404, 'mfa_factor_not_found', 'Factor not found'),
  mfaBadCode: () => new AuthError(422, 'mfa_verification_failed', 'Invalid code'),
  mfaChallengeExpired: () => new AuthError(422, 'mfa_challenge_expired', 'Challenge expired or already used'),
  mfaNameTaken: (name: string) => new AuthError(422, 'mfa_factor_name_conflict', `A 2-step method named "${name}" already exists`),
  insufficientAal: () => new AuthError(403, 'insufficient_aal', 'Complete 2-step verification first'),
  reauthNeeded: () => new AuthError(400, 'reauthentication_needed', 'Password update requires reauthentication'),
  reauthInvalid: () => new AuthError(400, 'reauthentication_not_valid', 'Verification code is invalid or has expired'),
  badRedirect: () => new AuthError(400, 'validation_failed', 'redirect_to is not an allowed URL'),
};
