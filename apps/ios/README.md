# Pizza for iPhone

Open `Pizza.xcodeproj` in Xcode 16 or later. Run the **Pizza** scheme on an iPhone or simulator running iOS 17 or later. The app icon links to the desktop icon in this repository.

**Try the Demo** supplies in-memory computers to the same views as a live connection. It runs no commands and needs no account. Choose Tom and MacBook Pro to try the following flows.

- **Pizza** opens the selected computer’s global assistant. Type directly or tap **+ → Summarize tasks** to draft a question. Tap the computer name to switch devices.
- **Sidebar** opens from the top left or with a swipe from the left edge. Each workspace opens its current conversation. Tap the Pizza icon to return to the assistant. Decisions stay inline with their task. **Computer activity** links file changes and outcomes to their conversations.
- **Conversation history** at the top right searches the current workspace. Confirm before switching the desktop to a different thread or creating one. An idle conversation with user messages also offers branching.
- **Account** opens from the bottom of the sidebar. Sign-in photos and display names come from the account service. Desktop photo overrides stay on that computer. Usage appears here only when available. Manage sharing in **Privacy & Data**.

## Connect a computer

1. Sign in to Pizza Desktop and enable **Account & usage → Allow phone access**. Keep the computer online. Repeat for each computer and after each new desktop login.
2. Sign in on the iPhone with the same Pizza account. If the browser stays open, tap **Return to Pizza**.
3. With one computer online, the first connection opens automatically. Otherwise choose a computer. Later launches use the last selected desktop login for this sign-in. If that login is unavailable, choose explicitly. Drafts stay in memory per computer, workspace and conversation. The phone never replays an unconfirmed action after a disconnect.

Phone access lets all devices on the account run tasks with the computer's existing permissions and respond to pending approvals. Turn off the desktop switch to disconnect that computer. See [relay behavior and data scope](../../infra/mcp-oauth/accounts.md#optional-iphone-access).

English and Simplified Chinese use [the string catalog](Pizza/Localizable.xcstrings) and the iOS per-app language setting. Keep user content, workspace names and commands in their original language. Approval alerts follow the language sent at the phone's last registration.

## Test locally

Run from the repository root after installing dependencies with `npm ci` in the root, `infra/website` and `infra/mcp-oauth`.

```sh
npm run build
npm run test:runtime --prefix infra/mcp-oauth
node infra/mcp-oauth/test-ios-local.mjs
```

After `Pizza simulator fixture ready`, run the following in a second terminal. Choose an installed simulator. Omit the environment variable to run only the offline demo tests.

```sh
TEST_RUNNER_PIZZA_TEST_WORKER_PORT=18764 xcodebuild \
  -project apps/ios/Pizza.xcodeproj -scheme Pizza \
  -destination 'platform=iOS Simulator,name=iPhone 16 Pro' \
  -parallel-testing-enabled NO test
```

Only Debug simulator builds accept the loopback override. The fixture runs the bundled Worker, SQLite Durable Objects and two desktop hosts with simulated identities and agents. It uses a separate Keychain entry. Stop it with Ctrl+C.

For individual cases, restart the fixture with the indicated option. Keep the port above, add the runner variable to `xcodebuild` and select `-only-testing:PizzaUITests/LocalRelayUITests/<test>`.

| Test | Fixture option | Runner variable |
| --- | --- | --- |
| `testEnglishRelay` with the Allow button | `PIZZA_TEST_CONSENT=auto` | `TEST_RUNNER_PIZZA_TEST_CONSENT=auto` |
| `testEnglishRelay` with an interrupted callback wait | `PIZZA_TEST_CONSENT=manual` | `TEST_RUNNER_PIZZA_TEST_CONSENT=manual` |
| `testRelay` with no usage | Append `--empty` | `TEST_RUNNER_PIZZA_TEST_EMPTY=1` |
| `testReconnect` | `PIZZA_TEST_RECONNECT=1` | `TEST_RUNNER_PIZZA_TEST_RECONNECT=1` |
| `testApprovalNotification` | `PIZZA_TEST_PUSH_SIM=<simulator UDID>` | `TEST_RUNNER_PIZZA_TEST_PUSH=1` |
| `testDeleteFixtureAccount` | `PIZZA_TEST_APPLE=1` | `TEST_RUNNER_PIZZA_TEST_DELETE=1` |

The push test grants notification permission on the selected simulator and uses `simctl push`. For English alerts also set `PIZZA_TEST_ALERT_LANGUAGE=en` on the fixture and `TEST_RUNNER_PIZZA_TEST_ALERT_LANGUAGE=en` on the runner. Restart the fixture after the deletion test.

## Internal TestFlight builds

### GitHub Actions

Run **Actions → iOS TestFlight → Run workflow** on `main`. Leave `existing_build` empty for a new build. The workflow reads the iPhone version from Xcode, chooses the next build number from App Store Connect and verifies that **Pizza Internal** is testing the build. Avoid starting a local upload at the same time.

The `xcode-27` runner signs with the iOS 27 SDK. The app still supports iOS 17 and later. To test signing or a runner upgrade, select `verify_only` and leave `existing_build` empty. This checks the exported IPA without contacting App Store Connect or consuming a build number.

If Apple has already accepted an upload, enter its build number in `existing_build` to resume processing and group assignment. This skips signing and upload. Only valid internal builds for the current iOS version can be assigned.

The `ios-testflight` environment accepts deployments from `main` only. Keep the Apple Distribution identity in `IOS_DISTRIBUTION_P12_BASE64`, its password in `IOS_DISTRIBUTION_P12_PASSWORD` and the matching App Store profile for `ai.pizza.ios` in `IOS_APP_STORE_PROFILE_BASE64`. Both files use single-line Base64. Renew the certificate and profile together before expiry. The runner uses a temporary keychain. The repository's `APPLE_API_KEY`, `APPLE_API_ISSUER` and `APPLE_API_KEY_CONTENT` authenticate the upload and TestFlight API calls.

### Local Xcode

Sign in to Xcode with distribution access. Set `BUILD_NUMBER` to an integer higher than the last upload for this version, including builds from GitHub Actions.

```sh
bash apps/ios/testflight.sh "${BUILD_NUMBER:?Set BUILD_NUMBER first}"
```

The script exports an IPA under `apps/ios/build/` and checks the signature, application ID, production push entitlement and beta and debugging flags. Append `--upload` to upload after verification. Use `existing_build` in Actions or add the build to **Pizza Internal** in App Store Connect. [APNs credentials](../../infra/mcp-oauth/accounts.md#approval-notifications) stay on the Worker.

Public distribution requires a separate archive. Before submission, verify sign-in, deletion with a disposable account, device isolation and lock-screen notifications on a real iPhone. Check the [privacy policy](https://pizza.hertzbeat.com/privacy/), [support page](https://pizza.hertzbeat.com/support/) and App Store disclosures against the shipping build.

## App Store candidates

Run **Actions → iOS App Store Candidate → Run workflow** on `main`. The default run exports and verifies a disposable signed IPA. Enable `upload` only when preparing a new candidate. The job shares the TestFlight signing environment, build history and concurrency group. It waits for Apple to report a valid, unexpired `APP_STORE_ELIGIBLE` build for the current iOS version. It never assigns a testing group, submits a review or publishes a release. Check App Store Connect before retrying an interrupted upload.

To export a candidate locally, use `PIZZA_IOS_DISTRIBUTION=app-store bash apps/ios/testflight.sh "$BUILD_NUMBER"`. The script checks Xcode's exported distribution options. Omitting this environment variable keeps the internal-only default.

For review, provide a dedicated account on an isolated computer with sample projects. Keep that computer online throughout review. The local **Try the Demo → Tom → MacBook Pro** walkthrough demonstrates workspaces, pending actions, conversation history and switching computers without using a live provider. It cannot deliver APNs or execute real tasks. Verify the selected App Store version matches the archived marketing version and choose manual release.
