# Pizza for iPhone

Open `Pizza.xcodeproj` in Xcode 16 or later. Run the **Pizza** scheme on an iPhone or simulator running iOS 17 or later. The app icon links to the desktop icon in this repository.

Choose **Try the Demo** for in-memory sample computers and approvals. The demo runs no commands and needs no account.

## Connect a computer

1. Sign in to Pizza Desktop and enable **Account & usage → Allow phone access**. Keep the computer online. Repeat for each computer and after each new desktop login.
2. Sign in on the iPhone with the same Pizza account. After **Allow**, the app should open the computer list. If the browser stays open, tap **Return to Pizza**.
3. Select a computer and a workspace. Switching conversations also changes the active conversation on that desktop. Drafts stay in memory per computer, workspace and conversation. The phone never replays an unconfirmed action after a disconnect.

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

Sign in to Xcode with distribution access. Set `BUILD_NUMBER` to an integer higher than the last upload for this version.

```sh
bash apps/ios/testflight.sh "${BUILD_NUMBER:?Set BUILD_NUMBER first}"
```

The script exports an IPA under `apps/ios/build/` and checks the signature, application ID, production push entitlement and beta and debugging flags. Append `--upload` to upload after verification. Once processing finishes, add the build to **Pizza Internal** in App Store Connect. [APNs credentials](../../infra/mcp-oauth/accounts.md#approval-notifications) stay on the Worker.

Public distribution requires a separate archive. Before submission, verify sign-in, deletion with a disposable account, device isolation and lock-screen notifications on a real iPhone. Check the [privacy policy](https://pizza.hertzbeat.com/privacy/), [support page](https://pizza.hertzbeat.com/support/) and App Store disclosures against the shipping build.
