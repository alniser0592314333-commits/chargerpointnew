# Sarah WhatsApp account recovery — implementation notes

## Agreed customer experience
- Ask whether WhatsApp is active on the same local mobile number saved in the customer record.
- If yes, derive two recipient variants from the local 05XXXXXXXX value: remove exactly the leading trunk zero, then prefix once with +970 and once with +972.
- Send the same six-character, one-time recovery code to both variants concurrently through Meta WhatsApp Cloud API using an approved AUTHENTICATION template.
- A successful HTTP response only means Meta accepted the message. The request remains pending until a delivery webhook reports at least one destination as delivered.
- One delivered destination is sufficient. If both destinations become failed, move the request to manual review and tell the customer that the administration will follow up.
- If the customer chooses No WhatsApp, create a manual review request immediately.
- Notify the administration for every request and every final outcome. Never include the OTP, password, access token, or full phone number in notifications.

## Secure in-app configuration\n- Open Settings → WhatsApp API Settings (Super Admin or an administrator with settings:manage).\n- Enter the Meta credentials and approved template details in the form, then save.\n- The access token, webhook verification token, and Meta app secret are stored as one encrypted Supabase Vault secret. The browser never receives their saved values. Blank secret inputs preserve the previously saved value when rotating other settings.\n- The customer recovery sender and signed webhook load the configuration server-side from Vault. Do not add these values to normal database tables, app environment files, GitHub, or the AI provider settings.
- If Meta does not report a final delivery status before the temporary recovery request expires, opening the administrator review panel moves it to manual review, invalidates the temporary code, and records a timeout audit event. Late delivery webhooks cannot approve a request after it has moved to manual review.\n\n## Required WhatsApp configuration fields
- WHATSAPP_ACCESS_TOKEN: long-lived/system-user token with whatsapp_business_messaging.
- WHATSAPP_PHONE_NUMBER_ID: registered Cloud API sender phone-number ID.
- WHATSAPP_GRAPH_API_VERSION: pinned Graph API version, updated deliberately.
- WHATSAPP_OTP_TEMPLATE_NAME: approved authentication template name.
- WHATSAPP_OTP_TEMPLATE_LANGUAGE: exact approved template language code.
- WHATSAPP_WEBHOOK_VERIFY_TOKEN: random verification token for Meta webhook setup.
- WHATSAPP_APP_SECRET: Meta app secret for X-Hub-Signature-256 verification.

Secrets must never be stored in the browser, application bundle, database rows, GitHub, or Sarah's model context.

## Meta setup required before live delivery
1. A WhatsApp Business Account and a registered Cloud API sender number.
2. A system-user access token with messaging permission.
3. An approved Arabic AUTHENTICATION template whose body includes the OTP parameter.
4. An approved AUTHENTICATION template with a COPY_CODE OTP button. Meta's send payload supplies the same code in both the body and button components.
5. A public HTTPS webhook endpoint subscribed to message status updates.
6. Webhook signature verification and idempotent event processing.

For the COPY_CODE template, configure the body with Meta's security recommendation and set its footer expiry to 15 minutes. The template must be APPROVED in the WABA used by the configured sender number before enabling customer traffic.

## Safety and delivery semantics
- Store WAMIDs and delivery statuses, not OTP values or full recipient numbers, in the delivery audit table.
- Verify webhook signatures before accepting status updates.
- Deduplicate webhook notifications by WAMID/status/timestamp.
- A 200 response from /messages is ACCEPTED, not DELIVERED. Do not change the customer's Auth password, set must_change_password, or revoke existing sessions before a signed webhook confirms delivery. On confirmed delivery, apply the password-change requirement and revoke existing sessions; make this transition retry-safe.
- One successful delivery is enough; the same OTP remains single-use and expires after 15 minutes.
- If both variants fail, do not tell the customer a code was sent. Preserve the manual admin approval route.
- Rate-limit requests and prevent multiple active reset requests per customer.
- Do not reveal whether a customer account or phone exists in public responses.
- No production schema migration or Edge Function deployment until the code is reviewed, tested, and Meta credentials/templates/webhook are configured.

## Phone normalization
Only local Palestinian mobile numbers matching 05XXXXXXXX are accepted. The single leading 0 is removed, then both country prefixes are prepended. No repeated prefixing or arbitrary international-number rewriting is permitted.
