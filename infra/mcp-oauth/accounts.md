# Pizza cloud accounts

Open the avatar menu in the bottom left of the sidebar and choose **Account & usage → Sign in or sign up**. Choose Apple, Google or GitHub on the Pizza website and authorize Pizza Desktop. First sign-in creates a Pizza profile. Use the same Clerk account on each device. With Hide My Email, sign in with the same Apple Account on both devices. The relay never uses email addresses to match accounts.

Once signed in, the sidebar shows your profile photo. Open the avatar menu for your name, the last seven days of usage, settings and theme controls. **Account & usage → Edit profile** lets you change your synced Pizza display name and set a custom photo.

On sign-in the Worker refreshes the photo URL from Clerk or a verified Apple, Google or GitHub account. A new sign-in on one device also makes that URL available to other devices on their next sync. The local sidecar caches the downloaded image with the device session and clears it on sign-out. If there is no photo or the image is unavailable, the app shows initials.

A custom photo overrides the account photo only on this device. The app crops it to a 160 × 160 JPEG, stores it locally by Pizza account ID, and keeps it through sign-out. Choose **Use account photo → Save** (or **Remove photo → Save** if no provider photo is available) to clear the override.

If the browser remembers a previous account, choose **Use a different account → Sign out and switch** above the consent card. This signs out of Pizza in that browser only. Choose Apple, Google or GitHub, then check the identity on the consent screen before allowing access. The original desktop or iPhone request stays active until it expires. If it expires, start sign-in again in the app.

To keep the existing browser session, expand **Sign in with a different account** in the desktop app, choose **Copy sign-in link** and open the link in a private window on the same device. Keep the link private. It expires five minutes after you start signing in and stops working when you cancel or finish.

Signing in is optional. A Pizza account syncs the profile and usage of new local model calls. It does not sync chats, files, settings, API keys or model subscriptions. People sharing an operating system profile still share local workspaces and provider settings.

## Device sessions

The local sidecar opens a one-time listener on a random loopback port. It uses a fresh state and S256 PKCE challenge for each browser authorization, with a five-minute timeout. The Worker redeems the code against the configured Clerk application and checks the identity and verified social connections with Clerk. The Worker keeps no Clerk access or refresh tokens. The account storage key derives from the Clerk issuer and subject. Emails and display names never select a profile. Legacy usernames, passwords and sessions have no endpoints or migration path.

Each login creates an independent 30-day Pizza session. Signing out revokes this device's Pizza session. It leaves the browser's Clerk and social sessions alone. Offline sign-out removes the local token immediately, but cannot revoke its cloud copy. Browser sign-out leaves the separate Pizza sessions active. The signed Clerk deletion webhook removes the account and sessions when the Clerk identity is deleted. **Edit profile → Delete account** requires confirmation and a new authorization for the same identity. Cancellation is available until the browser grant is received. The desktop then removes the cancel control before sending the final deletion request. That request removes the user from Clerk, clears the Pizza cloud profile and usage, and revokes all Pizza sessions. Other devices discard their cached profile when they receive a session rejection or expire. The original event logs are untouched. The Worker keeps an empty retirement marker and the desktop records a digest of the retired Pizza user ID. These prevent a late exchange or a late model response from recreating the account or its queue.

The local sidecar owns the session token in a private SQLite file under the agent directory, separate from provider credentials. The UI receives the public authorization URL, profile, dashboard and sync state. Desktop account operations always target the local main agent, including from SSH workspaces. Remote agents do not receive the local login.

## Optional iPhone access

**Account & usage → Allow phone access** lets devices signed into the same Pizza account use this computer’s Main assistant, access local workspaces and review pending tool calls. The switch starts off for each desktop login. Access lasts while the local Main process stays connected, even if its window is closed. Turn the switch off to disconnect the computer. Signing out of the iPhone leaves other devices signed in.

Configure the iPhone OAuth client and deploy the Worker before distributing the app. The iPhone keeps its own session in the device Keychain. Both clients open outbound WebSockets under `/api/account/relay/`, with their own bearer tokens in the authorization header. The Worker validates each session and routes traffic within the corresponding `PIZZA_ACCOUNTS` Durable Object.

### Relay protocol

- **Discovery.** Each desktop connection receives a new ID. After a reconnect, the phone restores a selection only when the original desktop login has a unique match. Two computers can have the same name.
- **Subscriptions.** The phone selects a computer and an optional workspace with a fresh subscription ID. Main lists up to 100 registered local projects. Only the selected project can wake its agent. SSH targets are excluded. The phone discards frames from previous subscriptions and waits for a fresh snapshot before sending commands.
- **Actions.** The phone can switch or create conversations, branch from a visible user message in the current idle session, submit plain text (up to 4,096 UTF-16 units), stop the current turn or answer a pending approval. The desktop checks the session, turn and pending intent before accepting a decision. An approval applies once. Long or potentially sensitive operations require desktop approval. The phone never retries an unacknowledged action automatically.
- **Home and activity.** The directory includes up to 32 live tasks and 32 recent outcomes from up to eight recently used projects. The desktop reads only status and explicit titles from other projects. The selected workspace can include up to 48 recent events with timestamps, tool status, file names and line counts. Activity rows exclude paths, diffs, tool inputs and outputs. Older hosts omit these optional fields.
- **Data scope.** TLS protects both connections. The Worker can read hostnames, workspace and session titles, activity, selected messages, commands and decisions in transit. It does not write conversation bodies to account SQLite. Original events stay on the computer. The phone keeps chats and drafts in memory.

See the [wire types](../../packages/protocol/mobile.ts), [relay implementation](relay.mjs) and [iPhone simulator tests](../../apps/ios/README.md#test-locally).

### Approval notifications

Register the explicit App ID `ai.pizza.ios` with Push Notifications enabled. Use separate APNs topic-specific keys for Sandbox and Production, restricted to this App ID. Store `APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_PRIVATE_KEY`, `APNS_SANDBOX_KEY_ID` and `APNS_SANDBOX_PRIVATE_KEY` as Worker secrets. The private key values are the corresponding PKCS#8 .p8 contents. Use Wrangler's secret prompt or pipe JSON to `wrangler secret bulk`. Keep private keys out of source control and logs.

The authenticated `POST /api/account/push` endpoint binds the APNs token and environment to the current Pizza session. Registration replaces rotated tokens. Disabling notifications removes that registration on the next foreground check. Logout and account deletion remove registrations. Expired sessions are excluded. A phone can receive an alert even while disconnected from the relay. The Worker signs short-lived ES256 provider tokens and sends a generic notification with opaque routing IDs. No command or chat is included. Foreground alerts still work without APNs credentials.

Each registration may include the current Pizza app language in `alertLanguage` (`en` or `zh-Hans`). The Worker chooses the notification text per registration so that a device using a different system language still receives alerts in the app language. Registration refreshes on foreground entry. Removing the registration also removes the language. Older builds continue to receive the original Chinese text.

## Usage

**Account & usage** shows **Today**, **Last 7 days** and **Last 30 days** in the viewing device’s local time even when signed out or offline. The desktop app reads saved model calls from all local workspaces in the current Pizza session directory, across accounts. Calls from unsaved sessions and remote workspaces are excluded. Removing a workspace’s event log also removes its local totals on refresh.

Once signed in, switch between **This device** and **Cloud**. These views overlap and are never added together. Local history is never backfilled into the cloud.

For cloud sync, the client observes new assistant messages. The account active at the start of the model call owns the result. Each report contains a deduplication key, UTC date and 15-minute slot, model and provider identifiers, four token counts and estimated USD cost. Background retries and concurrent sidecars may deliver a report more than once. The server counts it once per user.

Reports wait in a local outbox until acknowledged. Offline mode disables uploads. Opening the cloud dashboard flushes the queue. The Worker aggregates by UTC quarter hour and retains up to 31 UTC dates to cover the last 30 local days. The device applies its calendar boundaries, including daylight saving changes, to both live and cached results. It never sends a time zone identifier. Old reports without a time slot retain their UTC date and trigger a notice on the dashboard. Cloud responses carry increasing revisions so slow refreshes cannot roll back newer names or usage. Older cloud rows are pruned on sync. The cloud dashboard includes cached tokens and excludes guest activity, prior history and sessions started with `--no-session`. These client-reported totals are informational and must never be used for billing or quota enforcement.

## Service and verification

### Clerk

Use a dedicated Pizza Clerk application with only Apple, Google and GitHub enabled for sign-up and sign-in. Disable password, email, phone and username sign-in. Configure the production social connections with their own provider credentials and the callback shown by Clerk (`https://clerk.pizza.hertzbeat.com/v1/oauth_callback`). The Google Workspace broker is independent.

Both clients use Clerk’s browser flow for Sign in with Apple. In Apple Developer, enable Sign in with Apple on the primary App ID `ai.pizza.ios` and associate the web Services ID `ai.pizza.signin` with it. Register `clerk.pizza.hertzbeat.com` and the Clerk callback above. Configure Clerk’s Apple social connection with that Services ID, team ID and a dedicated Sign in with Apple key for this app. Keep its private backup outside the repository. Neither the Worker nor CI needs this key. APNs uses separate keys. Register Clerk’s sending address with Apple's private email relay if sending mail to hidden addresses.

The iPhone account screen also supports deletion using a fresh same-account grant. Pizza receives a Clerk authorization code and has no Apple provider token to revoke directly. The [privacy page](https://pizza.hertzbeat.com/privacy/#en) explains how users can stop using Pizza under Sign in with Apple. Check provider revocation behavior again before a public release.

In each Clerk instance, register **Pizza Desktop** as a public OAuth application with required PKCE, consent enabled, scopes `openid profile`, and a redirect URI of `http://127.0.0.1/callback`. Clerk accepts the dynamically chosen loopback port. Verify DNS and SSL for both the Frontend API and Account Portal. Keep the hosted portal available as a fallback.

In the same instance register **Pizza for iPhone** as a separate public OAuth client with required PKCE, consent enabled and the same requested scopes. Its only redirect URI is `https://pizza.hertzbeat.com/api/account/ios/callback`. If both sides opt in to `handoff` during configuration, the iPhone also waits for the validated response via `POST /api/account/ios/result`. A fresh return key is separate from PKCE. Only its digest appears in the browser state. Each attempt uses a separate object in the `ios-return:` namespace, outside account storage. An early result is kept in memory for up to 30 seconds and read once. The browser offers a fixed `ai.pizza.ios://oauth/callback` link if the wait is interrupted. Previous versions retain the automatic redirect. The iPhone checks state and sends the original HTTPS URI with its proof. The Worker chooses the client by the exact redirect URI for both sign-in and account deletion. The original loopback flow remains available for desktop and older builds.

Deploy and check the website routes before configuring the production instance under **Developer → Paths**. Sign-in and signing out use `https://pizza.hertzbeat.com/account/sign-in`, sign-up uses `https://pizza.hertzbeat.com/account/sign-up` and OAuth consent uses `https://pizza.hertzbeat.com/account/oauth-consent`. The desktop browser-account link and web sign-in fallback use `https://pizza.hertzbeat.com/account/user`. A desktop authorization takes precedence over that fallback. Leave device verification on the hosted portal. To roll back, restore the four component paths to Account Portal before removing the custom pages.

### Worker

The Worker reserves `/api/account/*` and uses the existing SQLite Durable Object binding. Supply these bindings via Wrangler secrets for production and an ignored `infra/mcp-oauth/.dev.vars` for the development instance. Use matching values from a single instance.

| Binding | Value |
| --- | --- |
| `CLERK_FRONTEND_API_URL` | HTTPS Clerk issuer without a trailing slash, e.g. `https://clerk.pizza.hertzbeat.com` |
| `CLERK_OAUTH_CLIENT_ID` | Public client ID of the Clerk Pizza Desktop application |
| `CLERK_IOS_OAUTH_CLIENT_ID` | Public client ID of Pizza for iPhone in the same Clerk instance |
| `CLERK_SECRET_KEY` | Server-only Clerk Backend API key for user lookup and deletion |
| `CLERK_WEBHOOK_SIGNING_SECRET` | Signing secret for this Clerk instance’s deletion webhook |

### Deletion webhook

Deploy the Worker before rolling out the desktop update. In the dedicated Clerk application, add an endpoint for `user.deleted` at `https://pizza.hertzbeat.com/api/account/webhook`. Store the endpoint’s signing secret in the matching Worker with `npx wrangler secret put CLERK_WEBHOOK_SIGNING_SECRET` from `infra/mcp-oauth`. Use the interactive prompt and keep the value out of source control and command arguments.

The endpoint verifies the signature against the raw body and checks the delivery timestamp. It returns 503 if the secret is absent. Failed deliveries can be retried. Only an authenticated deletion removes data. The handler never sends a deletion back to Clerk. Check delivery in the Clerk dashboard with an isolated test identity and verify that a prior device session is rejected. Never use a real user's identity to test deletion.

### Local verification

`GET /api/account/health` checks the base account bindings. `POST /api/account/config` with `{}` returns the public issuer and desktop client ID. With `{"platform":"ios"}` it returns the issuer, iPhone client ID and HTTPS redirect URI, or 503 if the iPhone client is missing. Use JSON POST requests and a Pizza device bearer to access authenticated operations. The runtime test simulates Clerk and Google, exercises the compiled Worker in workerd and needs no secrets.

Run from the repository root after installing dependencies in the root, web, website and Worker projects.

```sh
npm run build
npm test -- test/cloud-account.test.ts test/local-usage.test.ts test/account-transport.web.test.ts test/account-avatar.web.test.ts test/google-desktop-registration.test.ts
npm run test:runtime --prefix infra/mcp-oauth
npm run dev --prefix infra/mcp-oauth -- --local --infer-origin-from-routes=false --port 8787
```

In another terminal, point the development bridge at the local Worker. This uses a separate development login database.

```sh
PIZZA_ACCOUNT_URL=http://127.0.0.1:8787 npm run dev --prefix apps/web
```

Open `http://127.0.0.1:1420/settings?page=account`. For a second device use a separate agent directory via `PIZZA_CODING_AGENT_DIR`. The production origin is fixed to `https://pizza.hertzbeat.com`. Only loopback development overrides are accepted.
