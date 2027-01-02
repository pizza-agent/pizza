import XCTest

@MainActor
final class PizzaUITests: XCTestCase {
	private let app = XCUIApplication()

	private func launch(english: Bool = false) {
		continueAfterFailure = false
		app.launchArguments = ["-PizzaUITest", "-AppleLanguages", english ? "(en)" : "(zh-Hans)",
							   "-AppleLocale", english ? "en_US" : "zh_CN"]
		app.launch()
	}

	private func tap(_ id: String, file: StaticString = #filePath, line: UInt = #line) {
		let button = app.buttons[id]
		XCTAssertTrue(button.waitForExistence(timeout: 5), id, file: file, line: line)
		if id == "cloud.sessions" {
			XCTAssertTrue(button.wait(for: \.isHittable, toEqual: true, timeout: 5), file: file, line: line)
		}
		button.tap()
	}

	private func enterLaptop() {
		launch()
		tap("体验演示")
		tap("login.Tom")
		tap("cloud.MacBook Pro")
		XCTAssertTrue(app.textViews["cloud.composer"].waitForExistence(timeout: 4))
	}

	private func capture(_ name: String) {
		guard ProcessInfo.processInfo.environment["PIZZA_CAPTURE"] == "1" else { return }
		let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
		shot.name = name
		shot.lifetime = .keepAlways
		add(shot)
	}

	func testHomeAndActivity() {
		enterLaptop()
		capture("home")
		XCTAssertEqual(app.tabBars.count, 0)
		XCTAssertFalse(app.buttons["cloud.usage"].exists)
		tap("cloud.workspaces")
		XCTAssertTrue(app.buttons["project.pizza"].waitForExistence(timeout: 4))
		capture("sidebar")
		tap("cloud.account")
		XCTAssertTrue(app.buttons["account.manage"].waitForExistence(timeout: 4))
		capture("account")
		tap("cloud.account.usage")
		XCTAssertTrue(app.staticTexts["演示模式下显示的是示例用量。"].waitForExistence(timeout: 5))
		XCTAssertTrue(app.descendants(matching: .any)["usage.scope"].exists)
		capture("demo-usage")
		tap("usage.done")
		tap("完成")
		tap("project.pizza")
		reviewCommand()
		XCTAssertTrue(app.staticTexts["approval.command"].waitForExistence(timeout: 4))
		capture("review")
		tap("approval.once")
		tap("确认允许")
		XCTAssertTrue(app.staticTexts["已允许操作"].waitForExistence(timeout: 5))
		XCTAssertNotEqual(app.buttons["cloud.sessions"].value as? String, "待确认")
		capture("chat")
		tap("chat.back")
		tap("cloud.workspaces")
		tap("cloud.activity")
		XCTAssertTrue(app.buttons.containing(NSPredicate(format: "label CONTAINS '已允许操作'")).firstMatch.waitForExistence(timeout: 4))
		capture("activity")
		XCTAssertTrue(app.textFields["browser.query"].waitForExistence(timeout: 4))
		app.textFields["browser.query"].tap()
		app.typeText("restore.ts")
		XCTAssertTrue(app.buttons.containing(NSPredicate(format: "label CONTAINS 'restore.ts'")).firstMatch.waitForExistence(timeout: 4))
		XCTAssertFalse(app.buttons.containing(NSPredicate(format: "label CONTAINS 'restore.test.ts'")).firstMatch.exists)
		tap("完成")
	}

	private func reviewCommand() {
		let action = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'cloud.approval.'")).firstMatch
		XCTAssertTrue(action.waitForExistence(timeout: 5))
		capture("pending")
		action.tap()
	}

	func testLanguageAndSummary() {
		launch(english: true)
		XCTAssertEqual(app.buttons["login.pizza"].label, "Sign In or Sign Up")
		app.descendants(matching: .any)["settings.language"].tap()
		XCTAssertTrue(app.buttons["Open Settings"].waitForExistence(timeout: 3))
		tap("Cancel")
		tap("Try the Demo")
		tap("login.Tom")
		tap("cloud.MacBook Pro")
		XCTAssertTrue(app.textViews["cloud.composer"].waitForExistence(timeout: 5))
		capture("home-en")
		tap("composer.more")
		tap("Summarize tasks")
		tap("Send message")
		XCTAssertTrue(app.buttons["summary.Speed up the website"].waitForExistence(timeout: 4))
		tap("summary.Speed up the website")
		XCTAssertTrue(app.buttons["Stop task"].waitForExistence(timeout: 4))
	}

	func testChatAndBranch() {
		enterLaptop()
		tap("cloud.workspaces")
		tap("project.pizza")
		reviewCommand()
		tap("拒绝")
		XCTAssertTrue(app.staticTexts["已拒绝操作"].waitForExistence(timeout: 4))
		tap("cloud.sessions")
		tap("chat.branch")
		app.buttons["branch.message"].firstMatch.tap()
		XCTAssertTrue(app.staticTexts["已从历史消息创建分支"].waitForExistence(timeout: 4))
		tap("cloud.sessions")
		XCTAssertTrue(app.buttons["cloud.create"].waitForExistence(timeout: 4))
		XCTAssertGreaterThanOrEqual(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'thread.'")).count, 3)
	}

	func testWorkspacesAndNewChat() {
		enterLaptop()
		tap("cloud.workspaces")
		XCTAssertTrue(app.buttons["project.pizza"].waitForExistence(timeout: 4))
		capture("projects")
		tap("project.pizza")
		XCTAssertTrue(app.buttons["chat.back"].waitForExistence(timeout: 4))
		tap("cloud.sessions")
		XCTAssertTrue(app.buttons["cloud.create"].waitForExistence(timeout: 4))
		capture("sessions")
		tap("cloud.create")
		tap("history.create")
		XCTAssertTrue(app.descendants(matching: .any)["cloud.composer"].waitForExistence(timeout: 5))
		tap("chat.back")
		XCTAssertTrue(app.buttons["cloud.workspaces"].waitForExistence(timeout: 4))
	}

	func testSwitchComputers() {
		enterLaptop()
		tap("cloud.switch")
		XCTAssertTrue(app.buttons["cloud.Mac mini"].waitForExistence(timeout: 4))
		capture("computers")
		tap("cloud.Mac mini")
		XCTAssertTrue(app.staticTexts["想让我帮你做什么？"].waitForExistence(timeout: 5))
		capture("empty")
		tap("cloud.workspaces")
		tap("project.pizza-desktop")
		tap("停止任务")
		XCTAssertTrue(app.staticTexts["已停止任务"].waitForExistence(timeout: 4))
		tap("cloud.switch")
		tap("cloud.MacBook Pro")
		XCTAssertTrue(app.staticTexts["试吃会流程.md"].waitForExistence(timeout: 4))
	}

	func testSearchLists() {
		enterLaptop()
		tap("cloud.workspaces")
		let field = app.textFields["browser.query"]
		XCTAssertTrue(app.buttons["project.pizza"].waitForExistence(timeout: 4))
		tap("browser.search")
		XCTAssertTrue(field.waitForExistence(timeout: 4))
		app.typeText("WEB")
		XCTAssertTrue(app.buttons["project.pizza-web"].exists)
		XCTAssertFalse(app.buttons["project.pizza"].exists)
		tap("browser.cancel")
		tap("project.pizza")
		XCTAssertTrue(app.buttons["chat.back"].waitForExistence(timeout: 4))
		tap("cloud.sessions")
		XCTAssertTrue(app.buttons["cloud.create"].waitForExistence(timeout: 4))
		XCTAssertEqual(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'thread.'")).count, 2)
		field.tap()
		app.typeText("missing")
		XCTAssertEqual(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'thread.'")).count, 0)
		tap("browser.clear")
		XCTAssertEqual(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'thread.'")).count, 2)
	}

	func testSidebarGestureAndSearch() {
		launch(english: true)
		tap("Try the Demo")
		tap("login.Tom")
		tap("cloud.MacBook Pro")
		XCTAssertTrue(app.textViews["cloud.composer"].waitForExistence(timeout: 4))
		let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.03, dy: 0.5))
		let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.5))
		edge.press(forDuration: 0.1, thenDragTo: middle)
		tap("browser.search")
		let field = app.textFields["browser.query"]
		XCTAssertTrue(field.waitForExistence(timeout: 4))
		field.tap()
		app.typeText("release notes")
		let match = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'match.pizza.'")).firstMatch
		XCTAssertTrue(match.waitForExistence(timeout: 4))
		match.tap()
		tap("Switch Conversation")
		XCTAssertTrue(app.textViews["cloud.composer"].waitForExistence(timeout: 4))
		XCTAssertTrue(app.buttons["cloud.switch"].label.contains("Draft release notes"))
		XCTAssertEqual(app.buttons["cloud.sessions"].value as? String, "Needs approval")
		edge.press(forDuration: 0.1, thenDragTo: middle)
		XCTAssertTrue(app.buttons["cloud.workspaces"].waitForExistence(timeout: 4))
	}

	func testOfflineDraft() {
		enterLaptop()
		tap("cloud.switch")
		tap("cloud.Studio PC")
		XCTAssertTrue(app.buttons["电脑已断开，切换电脑"].waitForExistence(timeout: 4))
		XCTAssertFalse(app.buttons["发送消息"].isEnabled)
	}

	func testAccountIsolationAndDesktopSignIn() {
		enterLaptop()
		tap("cloud.workspaces")
		tap("cloud.account")
		tap("退出登录")
		tap("退出此账号")
		tap("体验演示")
		tap("login.Lin")
		XCTAssertTrue(app.buttons["demo.add"].waitForExistence(timeout: 5))
		XCTAssertFalse(app.buttons["cloud.usage"].exists)
		XCTAssertFalse(app.buttons["cloud.MacBook Pro"].exists)
		tap("demo.add")
		XCTAssertTrue(app.textViews["cloud.composer"].waitForExistence(timeout: 5))
		XCTAssertTrue(app.buttons["cloud.switch"].label.contains("Mac Studio"))
		XCTAssertFalse(app.staticTexts["试吃会流程.md"].exists)
		tap("cloud.workspaces")
		tap("cloud.account")
		XCTAssertTrue(app.buttons["account.manage"].waitForExistence(timeout: 4))
		XCTAssertFalse(app.buttons["cloud.account.usage"].exists)
	}
}
