"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	browserSupportsWebAuthn,
	browserSupportsWebAuthnAutofill,
	startAuthentication,
	WebAuthnAbortService,
} from "@simplewebauthn/browser";
import { KeyRound, Mail, ShieldCheck } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { AuthShell } from "@/components/auth/auth-shell";
import { Button, Input, Label } from "@/design-system";
import { TurnstileField } from "@/components/auth/turnstile";
import { authErrorText } from "@/lib/auth/error-messages";
import { isPasskeyCancellation } from "@/lib/auth/webauthn/browser-errors";
import { PASSWORD_SIGN_IN } from "@/lib/fork/sign-in";
import {
	finishPasskeyLogin,
	requestPasskeyLoginOptions,
	submitLogin,
	submitMfaCode,
	submitPasskeyLogin,
	submitPasskeyMfa,
} from "./utils";

export function LoginClient({
  adding = false,
  accessSignIn = false,
  accessError,
}: {
  adding?: boolean;
  /** Sign-in through Cloudflare Access is configured (FORK.md). */
  accessSignIn?: boolean;
  /** Why an Access sign-in sent the browser back here, from `?access=`. */
  accessError?: string;
}) {
  const { t } = useLanguage();
  const router = useRouter();
  const [error, setError] = useState<string | null>(() =>
    accessError === "rate_limited"
      ? t("authError.rateLimited")
      : accessError === "unavailable"
        ? t("auth.accessUnavailable")
        : accessError
          ? t("auth.accessDenied")
          : null,
  );
  const [loading, setLoading] = useState(false);
  const [turnstileReset, setTurnstileReset] = useState(0);
  // Set once the password is accepted for an account with a second factor.
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [methods, setMethods] = useState<string[]>([]);
  const [code, setCode] = useState("");
  const runningRef = useRef(false);

  const finish = useCallback((redirect?: string) => {
    router.replace(redirect ?? "/inbox");
    router.refresh();
  }, [router]);

  // Offer saved passkeys through the browser's credential picker. This is
  // conditional mediation: it never opens a modal on its own.
  useEffect(() => {
    let cancelled = false;
    // Without the email field there is nothing for the browser to offer the passkey in.
    if (!PASSWORD_SIGN_IN || !browserSupportsWebAuthn()) return;
    void (async () => {
      try {
        if (!(await browserSupportsWebAuthnAutofill())) return;
        const options = await requestPasskeyLoginOptions();
        if (cancelled || !options.options || !options.ceremonyToken) return;
        const response = await startAuthentication({
          optionsJSON: options.options as Parameters<typeof startAuthentication>[0]["optionsJSON"],
          useBrowserAutofill: true,
        });
        if (cancelled || runningRef.current) return;
        runningRef.current = true;
        setLoading(true);
        const { ok, data } = await finishPasskeyLogin(options, response);
        if (ok) finish(data.redirect);
      } catch {
        // No credential chosen, a cancelled prompt, or an unavailable
        // autofill surface is not an error on page load.
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      WebAuthnAbortService.cancelCeremony();
    };
  }, [finish]);

  async function onPasskey() {
    if (!browserSupportsWebAuthn()) {
      setError(t("passkey.browserUnsupported"));
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const { ok, data } = await submitPasskeyLogin();
      if (!ok) {
        setError(authErrorText(data.code, t, "passkey.loginFailed"));
        return;
      }
      finish(data.redirect);
    } catch (err) {
      setError(isPasskeyCancellation(err) ? t("authError.passkeyCancelled") : t("authError.passkeyUnavailable"));
    } finally {
      setLoading(false);
    }
  }

  async function onPasskeyMfa() {
    if (!challengeToken) return;
    setLoading(true);
    setError(null);
    try {
      const { ok, data } = await submitPasskeyMfa(challengeToken);
      if (!ok) {
        if (data.code === "passkey_expired") {
          setChallengeToken(null);
          setMethods([]);
        }
        setError(authErrorText(data.code, t, "passkey.loginFailed"));
        return;
      }
      finish(data.redirect);
    } catch (err) {
      setError(isPasskeyCancellation(err) ? t("authError.passkeyCancelled") : t("authError.passkeyUnavailable"));
    } finally {
      setLoading(false);
    }
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setLoading(true);
    setError(null);

    try {
      const { ok, data } = await submitLogin(new FormData(e.currentTarget));
      if (!ok) {
        setError(authErrorText(data.code, t, "auth.loginFailed"));
        setTurnstileReset((value) => value + 1);
        return;
      }
      if (data.mfaRequired && data.challengeToken) {
        setChallengeToken(data.challengeToken);
        setMethods(data.methods ?? []);
        return;
      }
      finish(data.redirect);
    } catch (error) {
      setError(
        error instanceof DOMException && error.name === "TimeoutError"
          ? t("auth.loginTimeout")
          : t("auth.loginUnreachable"),
      );
      setTurnstileReset((value) => value + 1);
    } finally {
      setLoading(false);
    }
  }

  async function onSubmitCode(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!challengeToken) return;
    setLoading(true);
    setError(null);
    try {
      const { ok, data } = await submitMfaCode(challengeToken, code);
      if (!ok) {
        if (data.code === "passkey_expired") {
          setChallengeToken(null);
          setMethods([]);
          setCode("");
        }
        setError(authErrorText(data.code, t, "auth.codeMismatch"));
        return;
      }
      finish(data.redirect);
    } catch {
      setError(t("auth.loginUnreachable"));
    } finally {
      setLoading(false);
    }
  }

  if (challengeToken) {
    // An empty method list means the server did not say, so keep the code
    // field: it is the only method that can still work.
    const hasCodeMethods = methods.length === 0 || methods.includes("totp") || methods.includes("recovery");
    const canUsePasskey = methods.includes("passkey");
    const description = canUsePasskey
      ? hasCodeMethods
        ? t("auth.mfaPasskeyOrCodeDescription")
        : t("auth.mfaPasskeyDescription")
      : methods.length === 0 || methods.includes("recovery")
        ? t("auth.mfaDescription")
        : t("auth.mfaCodeDescription");
    const codeLabel = methods.includes("recovery") ? t("auth.codeOrRecovery") : t("auth.codeLabel");
    return (
      <AuthShell
        icon={ShieldCheck}
        title={t("auth.mfaTitle")}
        description={description}
      >
        <form onSubmit={onSubmitCode} className="space-y-5">
          {canUsePasskey && (
            <div className="space-y-4">
              <Button
                type="button"
                className="h-11 w-full rounded-full"
                disabled={loading}
                onClick={() => void onPasskeyMfa()}
              >
                <KeyRound className="h-4 w-4" />
                {t("passkey.usePasskey")}
              </Button>
              {hasCodeMethods && (
                <p className="text-center text-xs uppercase tracking-wide text-neutral-400">{t("passkey.orCode")}</p>
              )}
            </div>
          )}
          {hasCodeMethods && (
            <>
              <div className="space-y-2">
                <Label htmlFor="code">{codeLabel}</Label>
                <Input
                  id="code"
                  name="code"
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  inputMode="text"
                  autoComplete="one-time-code"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  autoFocus
                  placeholder={t("auth.codePlaceholder")}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? "mfa-error" : undefined}
                  required={hasCodeMethods}
                />
              </div>
              <Button type="submit" className="h-11 w-full rounded-full px-6 active:scale-[0.98]" disabled={loading}>
                {loading ? t("auth.verifying") : t("auth.verify")}
              </Button>
            </>
          )}
          {error && (
            <p id="mfa-error" role="alert" className="rounded-2xl border border-red-100 bg-red-50 px-4 py-3 text-sm font-medium text-red-700">
              {error}
            </p>
          )}
          {!hasCodeMethods && (
            <p className="text-xs leading-5 text-neutral-500">{t("passkey.lostAllHint")}</p>
          )}
          <button
            type="button"
            className="w-full text-center text-sm text-neutral-500 hover:text-neutral-800"
            onClick={() => {
              setChallengeToken(null);
              setMethods([]);
              setCode("");
              setError(null);
            }}
          >
            {t("auth.backToSignIn")}
          </button>
        </form>
      </AuthShell>
    );
  }

  if (!PASSWORD_SIGN_IN) {
    // Fork (FORK.md): Cloudflare Access (a Cloudflare account or a code to the backup address) and passkeys only.
    return (
      <AuthShell
        icon={Mail}
        title={adding ? t("auth.addAnother") : t("auth.signIn")}
        description={t("auth.accessSignInDescription")}
      >
        <div className="space-y-5">
          {accessSignIn && (
            // A plain link, so a full page load: Cloudflare Access answers this path first and redirects
            // to its own sign-in host (the CSP's form-action 'self' would block a form doing that).
            <Button asChild className="h-11 w-full rounded-full">
              {/* eslint-disable-next-line next/no-html-link-for-pages -- an API route behind Access, not a page */}
              <a href="/api/auth/access">
                <ShieldCheck className="h-4 w-4" />
                {t("auth.accessSignIn")}
              </a>
            </Button>
          )}
          <Button
            type="button"
            variant={accessSignIn ? "outline" : "default"}
            className="h-11 w-full rounded-full"
            disabled={loading}
            onClick={() => void onPasskey()}
          >
            <KeyRound className="h-4 w-4" />
            {t("passkey.signIn")}
          </Button>
          {error && (
            <p id="login-error" role="alert" className="rounded-2xl border border-red-100 bg-red-50 px-4 py-3 text-sm font-medium text-red-700">
              {error}
            </p>
          )}
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      icon={Mail}
      title={adding ? t("auth.addAnother") : t("auth.signIn")}
      description={
        adding
          ? t("auth.addDescription")
          : t("auth.signInDescription")
      }
    >
      <form method="post" onSubmit={onSubmit} className="space-y-5">
        <div className="space-y-2">
          <Label htmlFor="email">{t("auth.email")}</Label>
          <Input
            id="email"
            name="email"
            type="email"
            autoComplete="username webauthn"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "login-error" : undefined}
            required
          />
        </div>
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="password">{t("auth.password")}</Label>
            <Link href="/forgot-password" className="text-xs font-medium text-blue-600 hover:underline">
              {t("auth.forgotPassword")}
            </Link>
          </div>
          <Input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "login-error" : undefined}
            required
          />
        </div>
        {error && (
          <p id="login-error" role="alert" className="rounded-2xl border border-red-100 bg-red-50 px-4 py-3 text-sm font-medium text-red-700">
            {error}
          </p>
        )}
        <TurnstileField resetSignal={turnstileReset} />
        <Button
          type="submit"
          className="h-11 w-full rounded-full px-6 active:scale-[0.98]"
          disabled={loading}
        >
          {loading ? t("auth.signingIn") : t("auth.signIn")}
        </Button>
        <p className="text-center text-xs uppercase tracking-wide text-neutral-400">{t("passkey.or")}</p>
        <Button
          type="button"
          variant="outline"
          className="h-11 w-full rounded-full"
          disabled={loading}
          onClick={() => void onPasskey()}
        >
          <KeyRound className="h-4 w-4" />
          {t("passkey.signIn")}
        </Button>
        {accessSignIn && !adding && (
          // A plain link, so a full page load: Cloudflare Access answers this path first and redirects
          // to its own sign-in host. Not <Link> (client navigation) and not a form, because the CSP's
          // form-action 'self' blocks a form submission that redirects off-site.
          <Button asChild variant="outline" className="h-11 w-full rounded-full">
            {/* eslint-disable-next-line next/no-html-link-for-pages -- an API route behind Access, not a page */}
            <a href="/api/auth/access">
              <Mail className="h-4 w-4" />
              {t("auth.accessSignIn")}
            </a>
          </Button>
        )}
        <details className="text-center">
          <summary className="cursor-pointer list-none text-xs font-medium text-neutral-500 underline decoration-neutral-300 underline-offset-2 hover:text-neutral-800 [&::-webkit-details-marker]:hidden">
            {t("passkey.cantUse")}
          </summary>
          <p className="mt-2 rounded-2xl border border-neutral-100 bg-neutral-50/60 px-4 py-3 text-left text-xs leading-5 text-neutral-500">
            {t("passkey.lostAllHint")}
          </p>
        </details>
      </form>
    </AuthShell>
  );
}
