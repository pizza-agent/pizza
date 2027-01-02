import XCTest

@MainActor
final class LocalRelayUITests: XCTestCase {
	private let app = XCUIApplication()

	private func launch(port: String, english: Bool = false) {
		continueAfterFailure = false
		app.launchEnvironment["PIZZA_TEST_WORKER_PORT"] = port
		app.launchArguments = ["-PizzaUITest", "-AppleLanguages", english ? "(en)" : "(zh-Hans)",
			"-AppleLocale", english ? "en_US" : "zh_CN"]
		app.launch()
	}

	private func tap(_ name: String, timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line) {
		let button = app.buttons[name]
		XCTAssertTrue(button.waitForExistence(timeout: timeout), name, file: file, line: line)
		if name == "cloud.sessions" {
			XCTAssertTrue(button.wait(for: \.isHittable, toEqual: true, timeout: 5), file: file, line: line)
		}
		button.tap()
	}

	// Only interact with the system sign-in prompt for the local simulator fixture.
	private func respondToLogin(continueLogin: Bool = true) {
		let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
		let alert = springboard.alerts.containing(.staticText, identifier: nil)
			.matching(NSPredicate(format: "label CONTAINS 'Pizza' AND label CONTAINS '127.0.0.1'")).firstMatch
		let labels = continueLogin ? ["继续", "Continue"] : ["取消", "Cancel"]
		let action = alert.buttons.matching(NSPredicate(format: "label IN %@", labels)).firstMatch
		XCTAssertTrue(action.waitForExistence(timeout: 8))
		action.tap()
		// A cold simulator can ignore the first tap during the alert animation.
		if !alert.waitForNonExistence(timeout: 2) {
			if action.isHittable { action.tap() }
			XCTAssertTrue(alert.waitForNonExistence(timeout: 3), "The local sign-in prompt is still open")
		}
	}

	#if DEBUG && targetEnvironment(simulator)
	func testDeleteFixtureAccount() throws {
		guard ProcessInfo.processInfo.environment["PIZZA_TEST_DELETE"] == "1",
			ProcessInfo.processInfo.environment["PIZZA_TEST_WORKER_PORT"] == "18764" else {
			throw XCTSkip("Only run against a disposable local account fixture.")
		}
		launch(port: "18764")
		tap("login.pizza")
		respondToLogin()
		XCTAssertTrue(app.buttons["cloud.Mac mini"].waitForExistence(timeout: 15))
		tap("cloud.account")
		tap("account.manage")
		tap("删除账号")
		tap("取消")
		XCTAssertTrue(app.buttons["account.edit"].exists)
		tap("删除账号")
		tap("验证身份并删除")
		respondToLogin()
		XCTAssertTrue(app.descendants(matching: .any)["login.appleRevocation"].waitForExistence(timeout: 15))
		XCTAssertTrue(app.staticTexts["Pizza 账号已删除，所有设备已退出登录。"].waitForExistence(timeout: 15))
		app.terminate()
		app.launchArguments.removeFirst()
		app.launch()
		XCTAssertTrue(app.buttons["login.pizza"].waitForExistence(timeout: 8))
	}
	#endif

	func testReconnect() throws {
		let env = ProcessInfo.processInfo.environment
		guard let port = env["PIZZA_TEST_WORKER_PORT"], env["PIZZA_TEST_RECONNECT"] == "1" else {
			throw XCTSkip("Requires the desktop reconnect fixture.")
		}
		launch(port: port)
		tap("login.pizza")
		respondToLogin()
		tap("cloud.MacBook Pro")
		tap("cloud.workspaces")
		tap("project.ws_123456abcdef")
		tap("cloud.approval.check")
		tap("拒绝")
		let confirmed = app.staticTexts["已拒绝本次测试。"]
		XCTAssertTrue(confirmed.waitForExistence(timeout: 6))
		let offline = app.buttons["电脑已断开，切换电脑"]
		XCTAssertTrue(offline.waitForExistence(timeout: 8))
		let field = app.textViews["cloud.composer"]
		field.tap()
		app.typeText("offline draft")
		XCTAssertTrue(offline.exists)
		XCTAssertFalse(app.buttons["发送消息"].isEnabled)
		XCTAssertTrue(offline.waitForNonExistence(timeout: 15))
		XCTAssertTrue(confirmed.waitForExistence(timeout: 8))
		XCTAssertTrue(field.waitForExistence(timeout: 5))
		XCTAssertEqual(field.value as? String, "offline draft")
		XCTAssertTrue(app.buttons["发送消息"].isEnabled)
		XCTAssertFalse(app.staticTexts["另一台同名电脑。"].exists)
		XCTAssertFalse(app.buttons["cloud.approval.check"].exists)
	}

	private func capture(_ name: String) {
		guard ProcessInfo.processInfo.environment["PIZZA_CAPTURE"] == "1" else { return }
		let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
		shot.name = name
		shot.lifetime = .keepAlways
		add(shot)
	}

	func testProfile() throws {
		guard let port = ProcessInfo.processInfo.environment["PIZZA_TEST_WORKER_PORT"] else {
			throw XCTSkip("Requires the local relay fixture.")
		}
		launch(port: port)
		tap("login.pizza")
		respondToLogin()
		tap("cloud.MacBook Pro", timeout: 15)
		tap("cloud.workspaces")
		tap("cloud.account")
		XCTAssertTrue(app.buttons["account.manage"].waitForExistence(timeout: 4))
		capture("profile")
		tap("account.manage")
		XCTAssertTrue(app.buttons["account.edit"].waitForExistence(timeout: 4))
		let avatar = app.descendants(matching: .any)["account.avatar"]
		XCTAssertTrue(avatar.waitForExistence(timeout: 5))
		XCTAssertEqual(avatar.value as? String, "登录头像")
		capture("manage")
		tap("account.edit")
		let name = app.textFields["account.name"]
		XCTAssertTrue(name.waitForExistence(timeout: 4))
		name.tap()
		app.typeText(" Studio")
		tap("保存")
		XCTAssertTrue(app.staticTexts["Tom Studio"].firstMatch.waitForExistence(timeout: 6))
		app.navigationBars.buttons.firstMatch.tap()
		tap("完成")
		XCTAssertTrue(app.buttons["cloud.account"].label.contains("Tom Studio"))
	}

	func testUsage() throws {
		guard let port = ProcessInfo.processInfo.environment["PIZZA_TEST_WORKER_PORT"],
			ProcessInfo.processInfo.environment["PIZZA_TEST_EMPTY"] != "1" else {
			throw XCTSkip("Requires the local relay fixture with usage.")
		}
		launch(port: port)
		tap("login.pizza")
		respondToLogin()
		XCTAssertTrue(app.buttons["cloud.MacBook Pro"].waitForExistence(timeout: 15))
		XCTAssertFalse(app.buttons["cloud.usage"].exists)
		capture("directory")
		tap("cloud.MacBook Pro")
		XCTAssertTrue(app.textViews["cloud.composer"].waitForExistence(timeout: 8))
		capture("home")
		tap("cloud.workspaces")
		tap("cloud.account")
		tap("cloud.account.usage")
		let total = app.descendants(matching: .any)["cloud.usage.total"]
		XCTAssertTrue(total.waitForExistence(timeout: 5))
		XCTAssertTrue(total.label.contains("14 次调用") && total.label.contains("128,700"), total.label)
		XCTAssertTrue(app.staticTexts["按模型"].exists)
		capture("usage")
		tap("usage.day.6")
		XCTAssertTrue(total.label.contains("2 次调用") && total.label.contains("24,700"), total.label)
		capture("day")
		tap("usage.reset")
		XCTAssertTrue(total.label.contains("14 次调用"), total.label)
		tap("近 30 天")
		XCTAssertTrue(total.label.contains("16 次调用") && total.label.contains("129,740"), total.label)
		capture("month")
		let start = app.buttons["usage.day.22"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
		let end = app.buttons["usage.day.29"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
		start.press(forDuration: 0.1, thenDragTo: end)
		XCTAssertTrue(total.label.contains("24,700"), total.label)
		tap("usage.done")
		tap("完成")
		tap("project.main")
		tap("cloud.switch")
		tap("cloud.Mac mini")
		tap("cloud.workspaces")
		tap("cloud.account")
		tap("cloud.account.usage")
		XCTAssertTrue(total.waitForExistence(timeout: 5))
		XCTAssertTrue(total.label.contains("128,700"), total.label)
	}

	func testUnifiedNavigation() throws {
		guard let port = ProcessInfo.processInfo.environment["PIZZA_TEST_WORKER_PORT"] else {
			throw XCTSkip("Requires the local relay fixture.")
		}
		launch(port: port)
		tap("login.pizza")
		respondToLogin()
		// Use the other host so testRelay can change its own desktop conversation.
		tap("cloud.Mac mini", timeout: 15)
		XCTAssertTrue(app.textViews["cloud.composer"].waitForExistence(timeout: 8))
		XCTAssertEqual(app.tabBars.count, 0)
		capture("connected")
		tap("cloud.workspaces")
		tap("project.ws_123456abcdef")
		tap("cloud.approval.check")
		XCTAssertTrue(app.staticTexts["approval.command"].waitForExistence(timeout: 8))
		XCTAssertTrue(app.staticTexts["runtime.ts"].exists)
		tap("拒绝")
		XCTAssertTrue(app.staticTexts["已拒绝本次测试。"].waitForExistence(timeout: 8))
		tap("cloud.sessions")
		tap("chat.branch")
		tap("branch.message")
		XCTAssertTrue(app.staticTexts["新分支已就绪。"].waitForExistence(timeout: 8))
		tap("chat.back")
		tap("cloud.workspaces")
		tap("cloud.activity")
		let denied = app.buttons.containing(NSPredicate(format: "label CONTAINS '已拒绝操作'")).firstMatch
		XCTAssertTrue(denied.waitForExistence(timeout: 5))
		denied.tap()
		tap("切换会话")
		XCTAssertTrue(app.staticTexts["已拒绝本次测试。"].waitForExistence(timeout: 8))
		tap("chat.back")
		tap("cloud.workspaces")
		tap("project.ws_123456abcdef")
		tap("cloud.sessions")
		tap("thread.docs")
		tap("切换会话")
		XCTAssertTrue(app.staticTexts["项目文档已整理。"].waitForExistence(timeout: 8))
	}

	func testComposer() throws {
		guard let port = ProcessInfo.processInfo.environment["PIZZA_TEST_WORKER_PORT"] else {
			throw XCTSkip("Requires the local relay fixture.")
		}
		launch(port: port)
		tap("login.pizza")
		respondToLogin()
		tap("cloud.MacBook Pro")
		let field = app.textViews["cloud.composer"]
		XCTAssertTrue(field.waitForExistence(timeout: 10))
		XCTAssertEqual(field.label, "给 Pizza 发消息")
		let send = app.buttons["发送消息"]
		XCTAssertFalse(send.isEnabled)
		field.tap()
		app.typeText("/help")
		XCTAssertTrue(app.staticTexts["composer.command"].waitForExistence(timeout: 3))
		XCTAssertFalse(send.isEnabled)
		app.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 5))
		let initial = "Check the recent changes.\nRun the following test:"
		app.typeText(initial)
		XCTAssertEqual(field.value as? String, initial)
		tap("composer.code")
		app.typeText("npm test -- --run")
		let code = initial + "\n\u{60}\u{60}\u{60}\nnpm test -- --run\n\u{60}\u{60}\u{60}\n"
		XCTAssertEqual(field.value as? String, code)
		XCTAssertGreaterThanOrEqual(field.frame.minY, app.buttons["cloud.sessions"].frame.maxY)
		XCTAssertLessThanOrEqual(field.frame.maxY, app.buttons["composer.code"].frame.minY + 1)
		tap("composer.expand")
		let editor = app.textViews["composer.expanded"]
		XCTAssertTrue(editor.waitForExistence(timeout: 5))
		XCTAssertEqual(editor.value as? String, code)
		app.typeText(" --watch=false")
		let edited = code.replacingOccurrences(of: "--run", with: "--run --watch=false")
		XCTAssertEqual(editor.value as? String, edited)
		tap("composer.expanded.send")
		XCTAssertTrue(app.staticTexts["与 AI 共享任务数据"].waitForExistence(timeout: 5))
		tap("sharing.cancel")
		XCTAssertTrue(editor.waitForExistence(timeout: 5))
		XCTAssertEqual(editor.value as? String, edited)
		XCTAssertFalse(app.staticTexts["MacBook Pro 已收到任务。"].exists)
		tap("完成")
		XCTAssertTrue(field.waitForExistence(timeout: 5))
		XCTAssertEqual(field.value as? String, edited)
		tap("发送消息")
		tap("sharing.confirm")
		XCTAssertTrue(app.staticTexts["MacBook Pro 已收到任务。"].waitForExistence(timeout: 6))
		XCTAssertTrue(app.buttons["停止任务"].exists)
		field.tap()
		app.typeText("next step")
		XCTAssertFalse(send.isEnabled)
		XCTAssertTrue(app.staticTexts["MacBook Pro 已收到任务。"].isHittable)
		tap("composer.dismiss")
		tap("停止任务")
		XCTAssertTrue(app.staticTexts["MacBook Pro 已停止任务。"].waitForExistence(timeout: 5))
		XCTAssertEqual(field.value as? String, "next step")
		XCTAssertTrue(send.isEnabled)
		tap("cloud.workspaces")
		tap("project.ws_123456abcdef")
		XCTAssertTrue(app.buttons["cloud.approval.check"].waitForExistence(timeout: 6))
		XCTAssertNotEqual(field.value as? String, "next step")
		tap("chat.back")
		XCTAssertTrue(field.waitForExistence(timeout: 5))
		XCTAssertEqual(field.value as? String, "next step")
	}

	func testApprovalNotification() throws {
		let env = ProcessInfo.processInfo.environment
		guard let port = env["PIZZA_TEST_WORKER_PORT"], env["PIZZA_TEST_PUSH"] == "1" else {
			throw XCTSkip("Requires the isolated notification simulator fixture.")
		}
		let english = env["PIZZA_TEST_ALERT_LANGUAGE"] == "en"
		launch(port: port, english: english)
		tap("login.pizza")
		respondToLogin()
		tap("cloud.notifications", timeout: 15)
		let board = XCUIApplication(bundleIdentifier: "com.apple.springboard")
		let permission = english ? "Allow Notifications" : "允许通知"
		if app.buttons[permission].waitForExistence(timeout: 2) {
			tap(permission)
			let allow = board.buttons.matching(NSPredicate(format: "label == 'Allow' OR label == '允许'")).firstMatch
			if allow.waitForExistence(timeout: 5) { allow.tap() }
		}
		tap(english ? "Done" : "完成")
		func send(_ text: String) {
			let field = app.descendants(matching: .any)["cloud.composer"]
			XCTAssertTrue(field.waitForExistence(timeout: 8))
			field.tap()
			app.typeText(text)
			tap(english ? "Send message" : "发送消息")
		}
		tap("cloud.Mac mini")
		send("notify")
		tap("sharing.confirm")
		tap("cloud.alert")
		XCTAssertTrue(app.staticTexts["approval.command"].waitForExistence(timeout: 8))
		XCTAssertEqual(app.staticTexts["approval.command"].label, "npm test")
		tap(english ? "Later" : "稍后")
		tap("cloud.switch")
		tap(english ? "Back to My Computers" : "返回我的电脑")
		tap("cloud.MacBook Pro")
		send("push")
		XCUIDevice.shared.press(.home)
		let title = english ? "Approval requested" : "有操作等待审批"
		let notification = board.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
		XCTAssertTrue(notification.waitForExistence(timeout: 12))
		notification.tap()
		XCTAssertTrue(app.staticTexts["approval.command"].waitForExistence(timeout: 12))
		XCTAssertEqual(app.staticTexts["approval.command"].label, "npm test")
		XCTAssertTrue(app.buttons["approval.once"].exists)
		XCTAssertTrue(app.buttons[english ? "Deny" : "拒绝"].exists)
	}

	func testEnglishRelay() throws {
		guard let port = ProcessInfo.processInfo.environment["PIZZA_TEST_WORKER_PORT"] else {
			throw XCTSkip("Requires the local relay fixture.")
		}
		launch(port: port, english: true)
		tap("login.pizza")
		respondToLogin(continueLogin: false)
		XCTAssertTrue(app.staticTexts["Sign-in canceled."].waitForExistence(timeout: 6))
		tap("login.pizza")
		respondToLogin()
		if let mode = ProcessInfo.processInfo.environment["PIZZA_TEST_CONSENT"] {
			let web = app.webViews.firstMatch
			XCTAssertTrue(web.staticTexts["Pizza simulator consent"].waitForExistence(timeout: 12))
			web.buttons["Allow"].tap()
			if mode == "manual" {
				let link = web.links.matching(NSPredicate(format: "label IN %@", ["Return to Pizza", "返回 Pizza"])).firstMatch
				XCTAssertTrue(link.waitForExistence(timeout: 8))
				link.tap()
			}
		}
		XCTAssertTrue(app.buttons["cloud.Mac mini"].waitForExistence(timeout: 15))
		XCTAssertTrue(app.staticTexts["My Computers"].exists)
		tap("cloud.account")
		if ProcessInfo.processInfo.environment["PIZZA_TEST_EMPTY"] == "1" {
			XCTAssertFalse(app.buttons["cloud.account.usage"].exists)
		} else {
			tap("cloud.account.usage")
			let usage = app.descendants(matching: .any)["cloud.usage.total"]
			XCTAssertTrue(usage.waitForExistence(timeout: 5))
			XCTAssertTrue(usage.label.contains("14 calls"), usage.label)
			capture("usage-en")
			tap("usage.done")
		}
		XCTAssertTrue(app.buttons["account.manage"].waitForExistence(timeout: 5))
		XCTAssertTrue(app.descendants(matching: .any)["settings.language"].label.contains("App Language"))
		tap("account.privacy")
		XCTAssertTrue(app.descendants(matching: .any)["Privacy Policy"].waitForExistence(timeout: 4))
		app.navigationBars.buttons.firstMatch.tap()
		tap("Done")
		tap("cloud.MacBook Pro")
		// Computer-provided content is always verbatim, even when Pizza is in English.
		XCTAssertTrue(app.staticTexts["这里是 MacBook Pro。需要我帮你检查最近的代码改动吗？"].waitForExistence(timeout: 5))
		XCTAssertEqual(app.textViews["cloud.composer"].label, "Message Pizza")
		XCTAssertTrue(app.buttons["Send message"].exists)
		tap("cloud.workspaces")
		tap("project.ws_123456abcdef")
		tap("cloud.approval.check")
		let command = app.staticTexts["approval.command"]
		XCTAssertTrue(command.waitForExistence(timeout: 5))
		XCTAssertEqual(command.label, "npm test")
		XCTAssertTrue(app.staticTexts["Medium risk"].exists)
		XCTAssertEqual(app.buttons["approval.once"].label, "Allow Once")
		XCTAssertTrue(app.buttons["Deny"].exists)
		tap("approval.once")
		tap("sharing.cancel")
		XCTAssertTrue(app.buttons["approval.once"].waitForExistence(timeout: 5))
		tap("approval.once")
		tap("sharing.confirm")
		// Consent alone never confirms a command.
		XCTAssertTrue(app.buttons["approval.once"].waitForExistence(timeout: 5))
		tap("Later")
		tap("chat.back")
		tap("cloud.workspaces")
		tap("cloud.account")
		tap("account.privacy")
		tap("account.sharing")
		XCTAssertEqual(app.buttons["sharing.confirm"].label, "Withdraw Permission")
		tap("sharing.confirm")
		XCTAssertTrue(app.buttons["account.sharing"].waitForExistence(timeout: 5))
		app.navigationBars.buttons.firstMatch.tap()
		tap("Done")
		tap("project.ws_123456abcdef")
		tap("cloud.approval.check")
		tap("approval.once")
		tap("sharing.cancel")
		tap("Later")
	}

	func testRelay() throws {
		guard let port = ProcessInfo.processInfo.environment["PIZZA_TEST_WORKER_PORT"] else {
			throw XCTSkip("Start the local Worker fixture and set TEST_RUNNER_PIZZA_TEST_WORKER_PORT.")
		}
		launch(port: port)
		tap("login.pizza")
		respondToLogin(continueLogin: false)
		XCTAssertTrue(app.staticTexts["已取消授权。"].waitForExistence(timeout: 6))
		tap("login.pizza")
		respondToLogin()
		XCTAssertTrue(app.buttons["cloud.Mac mini"].waitForExistence(timeout: 15))
		XCTAssertTrue(app.buttons["cloud.account"].label.contains("Tom"))
		let link = app.buttons["cloud.usage"]
		if ProcessInfo.processInfo.environment["PIZZA_TEST_EMPTY"] == "1" {
			XCTAssertFalse(link.waitForExistence(timeout: 3))
			tap("cloud.account")
			XCTAssertTrue(app.buttons["account.manage"].waitForExistence(timeout: 5))
			XCTAssertFalse(app.buttons["cloud.account.usage"].exists)
			tap("完成")
			tap("cloud.MacBook Pro")
			XCTAssertTrue(app.textViews["cloud.composer"].waitForExistence(timeout: 5))
			XCTAssertFalse(link.exists)
			return
		}
		XCTAssertFalse(link.exists)
		tap("cloud.account")
		tap("cloud.account.usage")
		let usage = app.descendants(matching: .any)["cloud.usage.total"]
		XCTAssertTrue(usage.waitForExistence(timeout: 5))
		XCTAssertTrue(usage.label.contains("14 次调用"), usage.label)
		tap("usage.done")
		tap("完成")
		tap("cloud.MacBook Pro")
		let field = app.descendants(matching: .any)["cloud.composer"]
		XCTAssertTrue(app.staticTexts["这里是 MacBook Pro。需要我帮你检查最近的代码改动吗？"].waitForExistence(timeout: 5))
		field.tap()
		app.typeText("Check the tests")
		tap("发送消息")
		tap("sharing.confirm")
		XCTAssertTrue(app.staticTexts["MacBook Pro 已收到任务。"].waitForExistence(timeout: 5))
		tap("cloud.switch")
		tap("cloud.Mac mini")
		XCTAssertTrue(app.staticTexts["这里是 Mac mini。构建环境已就绪。"].waitForExistence(timeout: 5))
		XCTAssertFalse(app.staticTexts["MacBook Pro 已收到任务。"].exists)
		XCTAssertFalse(app.buttons["停止任务"].exists)
		field.tap()
		app.typeText("on mini")
		tap("cloud.switch")
		tap("cloud.MacBook Pro")
		XCTAssertTrue(app.buttons["停止任务"].waitForExistence(timeout: 5))
		XCTAssertFalse(String(describing: field.value).contains("on mini"))
		tap("停止任务")
		XCTAssertTrue(app.staticTexts["MacBook Pro 已停止任务。"].waitForExistence(timeout: 5))
		tap("cloud.workspaces")
		XCTAssertTrue(app.buttons["project.ws_123456abcdef"].waitForExistence(timeout: 5))
		tap("project.ws_123456abcdef")
		tap("cloud.approval.check")
		let command = app.staticTexts["approval.command"]
		XCTAssertTrue(command.waitForExistence(timeout: 5))
		XCTAssertEqual(command.label, "npm test")
		XCTAssertGreaterThan(command.frame.height, 0)
		XCTAssertGreaterThan(command.frame.minY, app.buttons["稍后"].frame.maxY)
		XCTAssertLessThan(command.frame.maxY, app.buttons["approval.once"].frame.minY)
		tap("approval.once")
		tap("确认允许")
		XCTAssertTrue(app.staticTexts["已允许本次测试。"].waitForExistence(timeout: 6))
		tap("cloud.sessions")
		tap("thread.docs")
		tap("切换会话")
		XCTAssertTrue(app.staticTexts["项目文档已整理。"].waitForExistence(timeout: 6))
		field.tap()
		app.typeText("test")
		tap("发送消息")
		XCTAssertTrue(app.staticTexts["请求运行测试：test"].waitForExistence(timeout: 8))
		tap("cloud.approval.check")
		tap("拒绝")
		XCTAssertTrue(app.staticTexts["已拒绝本次测试。"].waitForExistence(timeout: 6))
		tap("cloud.sessions")
		tap("cloud.create")
		tap("history.create")
		XCTAssertTrue(app.staticTexts["新会话已就绪。"].waitForExistence(timeout: 6))
		tap("chat.back")
		XCTAssertTrue(app.staticTexts["MacBook Pro 已停止任务。"].waitForExistence(timeout: 5))
		tap("cloud.switch")
		tap("cloud.Mac mini")
		XCTAssertTrue(app.staticTexts["这里是 Mac mini。构建环境已就绪。"].waitForExistence(timeout: 5))
		XCTAssertEqual(field.value as? String, "on mini")
		app.launchArguments.removeFirst()
		app.terminate()
		app.launch()
		XCTAssertTrue(app.staticTexts["这里是 Mac mini。构建环境已就绪。"].waitForExistence(timeout: 10))
		XCTAssertTrue(app.buttons["cloud.switch"].label.contains("Mac mini"))
		tap("cloud.workspaces")
		tap("cloud.account")
		tap("退出登录")
		tap("退出此账号")
		XCTAssertTrue(app.buttons["login.pizza"].waitForExistence(timeout: 5))
	}
}
