"use client";

import { GOOGLE_TRACKING_ENABLED, openCookieSettings } from "../../lib/consent";

export default function CookieSettingsButton() {
  if (!GOOGLE_TRACKING_ENABLED) return null;

  return (
    <button type="button" onClick={openCookieSettings} className="al-footer-link">
      Cookie Settings
    </button>
  );
}
