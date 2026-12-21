"use client";

import Link from "next/link";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  GOOGLE_TRACKING_ENABLED,
  OPEN_SETTINGS_EVENT,
  getServerConsent,
  readConsent,
  saveConsent,
  subscribeConsent,
  type ConsentChoice,
} from "../../lib/consent";

// Script loading lives in ./GoogleTag.tsx; this component is only the
// visitor-facing banner and settings panel.

function subscribeNothing() {
  return () => {};
}

export default function CookieConsent() {
  // No optional cookies are used when Google tracking is switched off.
  return GOOGLE_TRACKING_ENABLED ? <CookieConsentBanner /> : null;
}

function CookieConsentBanner() {
  const consent = useSyncExternalStore(subscribeConsent, readConsent, getServerConsent);
  // Avoid a server/client mismatch: the banner depends on localStorage.
  const mounted = useSyncExternalStore(subscribeNothing, () => true, () => false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draft, setDraft] = useState<ConsentChoice>({ analytics: false, ads: false });

  useEffect(() => {
    function openSettings() {
      const current = readConsent();
      setDraft({ analytics: current.analytics, ads: current.ads });
      setSettingsOpen(true);
    }

    window.addEventListener(OPEN_SETTINGS_EVENT, openSettings);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, openSettings);
  }, []);

  function choose(choice: ConsentChoice) {
    setSettingsOpen(false);
    saveConsent(choice);
  }

  function openSettingsFromBanner() {
    setDraft({ analytics: consent.analytics, ads: consent.ads });
    setSettingsOpen(true);
  }

  if (!mounted) return null;
  if (consent.decided && !settingsOpen) return null;

  return (
    <div
      className="fixed bottom-6 left-6 right-6 z-50 mx-auto max-w-4xl"
      role="dialog"
      aria-modal="false"
      aria-labelledby="cookie-consent-title"
    >
      <div className="al-premium-card max-h-[80vh] overflow-y-auto p-6">
        <div className="flex flex-col gap-6 md:flex-row md:items-center md:justify-between">
          <div>
            <h3
              id="cookie-consent-title"
              className="text-xl font-semibold text-[var(--al-accent)]"
            >
              Cookie Preferences
            </h3>

            <p className="al-text mt-3 max-w-2xl text-sm leading-relaxed">
              With your permission, ArcheLoop uses Google Analytics to
              understand how the website is used, and Google Ads conversion
              measurement to see whether our adverts lead to purchases. Neither
              is used for personalised advertising, and your assessment answers
              and results are never shared with Google. Nothing loads unless
              you allow it.
            </p>

            <Link
              href="/privacy-policy"
              className="mt-4 inline-block text-sm font-medium text-[var(--al-accent)] transition hover:opacity-70"
            >
              View Privacy Policy →
            </Link>
          </div>

          {!settingsOpen && (
            <div className="flex flex-col gap-3 sm:flex-row md:flex-col lg:flex-row">
              <button
                type="button"
                onClick={() => choose({ analytics: false, ads: false })}
                className="al-button-secondary"
              >
                Reject all
              </button>

              <button
                type="button"
                onClick={openSettingsFromBanner}
                className="al-button-secondary"
              >
                Cookie settings
              </button>

              <button
                type="button"
                onClick={() => choose({ analytics: true, ads: true })}
                className="al-button-secondary"
              >
                Accept all
              </button>
            </div>
          )}
        </div>

        {settingsOpen && (
          <div className="mt-6 border-t border-[var(--al-border)] pt-6">
            <div className="space-y-5">
              <ConsentRow
                id="consent-necessary"
                title="Strictly necessary"
                description="Keeps you signed in, secures checkout and remembers these choices. Always on."
                checked
                disabled
              />

              <ConsentRow
                id="consent-analytics"
                title="Analytics"
                description="Google Analytics: anonymous page and funnel measurement, such as whether the assessment was started or completed. No answers or results are sent."
                checked={draft.analytics}
                onChange={(analytics) => setDraft((d) => ({ ...d, analytics }))}
              />

              <ConsentRow
                id="consent-ads"
                title="Advertising measurement"
                description="Google Ads conversion measurement: records that a purchase followed an ad click, with the amount paid. Not used for remarketing or personalised ads."
                checked={draft.ads}
                onChange={(ads) => setDraft((d) => ({ ...d, ads }))}
              />
            </div>

            <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:justify-end">
              <button
                type="button"
                onClick={() => choose({ analytics: false, ads: false })}
                className="al-button-secondary"
              >
                Reject all
              </button>

              <button
                type="button"
                onClick={() => choose(draft)}
                className="al-button-secondary"
              >
                Save choices
              </button>

              <button
                type="button"
                onClick={() => choose({ analytics: true, ads: true })}
                className="al-button-secondary"
              >
                Accept all
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ConsentRow({
  id,
  title,
  description,
  checked,
  disabled,
  onChange,
}: {
  id: string;
  title: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onChange?: (checked: boolean) => void;
}) {
  return (
    <div className="flex items-start gap-4">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange?.(e.target.checked)}
        className="mt-1 h-5 w-5 shrink-0 accent-[var(--al-accent)] disabled:opacity-60"
      />
      <label htmlFor={id} className="block">
        <span className="block font-semibold text-[var(--al-text)]">{title}</span>
        <span className="al-text mt-1 block text-sm leading-relaxed">{description}</span>
      </label>
    </div>
  );
}
