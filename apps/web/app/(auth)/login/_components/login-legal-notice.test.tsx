import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";

import { InstanceProvider } from "@/components/instance-provider";
import { PublicEnvProvider } from "@/components/shared/public-env-provider";
import { parsePublicEnv } from "@/lib/validators/validator.public-env";
import messages from "@/messages/fr.json";

import { LoginLegalNotice } from "./login-legal-notice";

// Design §7.2 hides Louez.io's /terms on an instance that does not bill its stores; the
// privacy policy is still served there, so the sign-in page still links it.

const render = (billingEnabled: boolean, sourceCodeUrl?: string) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="fr" timeZone="Europe/Paris" messages={messages}>
      <InstanceProvider
        config={{ standalone: false, emailConfigured: true, googleAuthConfigured: true, billingEnabled }}
      >
        <PublicEnvProvider config={parsePublicEnv({
          NEXT_PUBLIC_APP_URL: "https://example.test",
          NEXT_PUBLIC_SOURCE_CODE_URL: sourceCodeUrl,
        })}>
          <LoginLegalNotice />
        </PublicEnvProvider>
      </InstanceProvider>
    </NextIntlClientProvider>,
  );

test("with billing on, the sign-in page links the terms of service and the privacy policy", () => {
  const html = render(true);
  assert.match(html, /href="\/terms"/);
  assert.match(html, /En continuant, vous acceptez nos/);
  assert.match(html, /href="\/privacy"[^>]*>Politique de confidentialité</);
  assert.match(html, /href="https:\/\/github\.com\/Synapsr\/Louez"[^>]*>Code source</);
});

test("with billing off, the privacy policy and configured source archive are linked", () => {
  const html = render(false, "https://code.example.test/source.tar.gz");
  assert.doesNotMatch(html, /\/terms/);
  assert.doesNotMatch(html, /vous acceptez/);
  assert.match(html, /href="\/privacy"[^>]*>Politique de confidentialité</);
  assert.match(html, /href="https:\/\/code\.example\.test\/source\.tar\.gz"[^>]*>Code source</);
});
