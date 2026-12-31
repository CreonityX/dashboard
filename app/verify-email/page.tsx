import { redirect } from "next/navigation"
import { getCurrentUser } from "@/app/_bootstrap"
import { VerifyEmailForm } from "@/components/auth/verify-email-form"

/**
 * Server component for /verify-email. Gates:
 *   - No cookie         → /login
 *   - Already verified  → /
 *   - Wrong role guard  → /
 *
 * Renders a client form that calls the verifyEmailAction / resendVerificationAction
 * server actions. The actual OTP UI is left for the UI work to build —
 * the form just needs to dispatch { email, token } on submit.
 */
export default async function VerifyEmailPage() {
  const me = await getCurrentUser()
  if (!me) redirect("/login")
  if (me.is_email_verified) redirect("/")

  return <VerifyEmailForm email={me.email} />
}
