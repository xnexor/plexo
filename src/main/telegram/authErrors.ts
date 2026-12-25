/**
 * Whether a sign-in failure means "the account has two-step verification — ask for the
 * password". The phone flow surfaces Telegram's SESSION_PASSWORD_NEEDED as an RPC error
 * (errorMessage). The QR flow does not: GramJS catches that error inside
 * signInUserWithQrCode and, with no password callback supplied, rethrows a plain
 * Error("Account has 2FA enabled.") with no errorMessage — matching only the RPC code
 * left QR + 2FA stuck on that red error instead of moving to the password step
 * (an earlier build).
 */
export function isPasswordNeededError(error: unknown): boolean {
  const { errorMessage, message } =
    (error as { errorMessage?: string; message?: string } | null) ?? {}
  return /SESSION_PASSWORD_NEEDED|Account has 2FA enabled/.test(
    `${errorMessage ?? ''} ${message ?? ''}`
  )
}
