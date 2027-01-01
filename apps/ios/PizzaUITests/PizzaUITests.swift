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
		button.tap()
	}

	private func enterLaptop() {
		launch()
		tap("体验演示")
		tap("login.Tom")
		tap("cloud.MacBook Pro")
		XCTAssertTrue(app.buttons["home.message"].waitForExistence(timeout: 4))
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
		tap("cloud.usage")
		XCTAssertTrue(app.staticTexts["演示模式下显示的是示例用量。"].waitForExistence(timeout: 5))
		XCTAssertTrue(app.descendants(matching: .any)["usage.scope"].exists)
		capture("demo-usage")
		tap("usage.done")
		XCTAssertEqual(app.tabBars.buttons.count, 3)
		tap("session.修复会话恢复问题")
		XCTAssertTrue(app.staticTexts["approval.command"].waitForExistence(timeout: 4))
		capture("review")
		tap("approval.once")
		tap("确认允许")
		XCTAssertTrue(app.staticTexts["已允许操作"].waitForExistence(timeout: 5))
		capture("chat")
		tap("chat.back")
		app.tabBars.buttons["动态"].tap()
		XCTAssertTrue(app.buttons.containing(NSPredicate(format: "label CONTAINS '已允许操作'")).firstMatch.waitForExistence(timeout: 4))
		capture("activity")
		tap("browser.search")
		XCTAssertTrue(app.textFields["browser.query"].waitForExistence(timeout: 4))
		app.typeText("restore.ts")
		XCTAssertTrue(app.buttons.containing(NSPredicate(format: "label CONTAINS 'restore.ts'")).firstMatch.waitForExistence(timeout: 4))
		XCTAssertFalse(app.buttons.containing(NSPredicate(format: "label CONTAINS 'restore.test.ts'")).firstMatch.exists)
		tap("browser.cancel")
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
		XCTAssertTrue(app.buttons["home.message"].waitForExistence(timeout: 5))
		capture("home-en")
		tap("home.message")
		tap("Summarize tasks")
		tap("Send message")
		XCTAssertTrue(app.buttons["chat.branch"].waitForExistence(timeout: 4))
		tap("summary.Speed up the website")
		XCTAssertTrue(app.buttons["Stop task"].waitForExistence(timeout: 4))
	}

	func testChatAndBranch() {
		enterLaptop()
		tap("session.修复会话恢复问题")
		tap("拒绝")
		XCTAssertTrue(app.staticTexts["已拒绝操作"].waitForExistence(timeout: 4))
		tap("chat.branch")
		app.buttons["branch.message"].firstMatch.tap()
		XCTAssertTrue(app.staticTexts["已从历史消息创建分支"].waitForExistence(timeout: 4))
		tap("cloud.sessions")
		XCTAssertTrue(app.buttons["cloud.create"].waitForExistence(timeout: 4))
		XCTAssertGreaterThanOrEqual(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'thread.'")).count, 3)
	}

	func testWorkspacesAndNewChat() {
		enterLaptop()
		app.tabBars.buttons["工作区"].tap()
		XCTAssertTrue(app.buttons["project.pizza"].waitForExistence(timeout: 4))
		capture("projects")
		tap("project.pizza")
		XCTAssertTrue(app.buttons["cloud.create"].waitForExistence(timeout: 4))
		capture("sessions")
		tap("cloud.create")
		XCTAssertTrue(app.descendants(matching: .any)["cloud.composer"].waitForExistence(timeout: 5))
		tap("chat.back")
		XCTAssertTrue(app.buttons["cloud.create"].waitForExistence(timeout: 4))
	}

	func testSwitchComputers() {
		enterLaptop()
		tap("cloud.switch")
		XCTAssertTrue(app.buttons["cloud.Mac mini"].waitForExistence(timeout: 4))
		capture("computers")
		tap("cloud.Mac mini")
		XCTAssertFalse(app.buttons["session.修复会话恢复问题"].exists)
		tap("session.构建 macOS 安装包")
		tap("停止任务")
		XCTAssertTrue(app.staticTexts["已停止任务"].waitForExistence(timeout: 4))
		tap("cloud.switch")
		tap("cloud.MacBook Pro")
		XCTAssertTrue(app.buttons["session.修复会话恢复问题"].waitForExistence(timeout: 4))
	}

	func testSearchLists() {
		enterLaptop()
		tap("browser.search")
		let field = app.textFields["browser.query"]
		XCTAssertTrue(field.waitForExistence(timeout: 5))
		app.typeText("HERTZ")
		XCTAssertTrue(app.buttons["session.排查告警重复推送"].exists)
		XCTAssertFalse(app.buttons["session.修复会话恢复问题"].exists)
		tap("browser.cancel")
		XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 4))
		XCTAssertTrue(app.buttons["session.修复会话恢复问题"].waitForExistence(timeout: 4))
		app.tabBars.buttons["工作区"].tap()
		XCTAssertTrue(app.buttons["project.pizza"].waitForExistence(timeout: 4))
		tap("browser.search")
		XCTAssertTrue(field.waitForExistence(timeout: 4))
		app.typeText("web")
		XCTAssertTrue(app.buttons["project.pizza-web"].exists)
		XCTAssertFalse(app.buttons["project.pizza"].exists)
		tap("browser.cancel")
		tap("project.pizza")
		XCTAssertTrue(app.buttons["cloud.create"].waitForExistence(timeout: 4))
		XCTAssertEqual(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'thread.'")).count, 2)
		field.tap()
		app.typeText("missing")
		XCTAssertEqual(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'thread.'")).count, 0)
		tap("browser.clear")
		XCTAssertEqual(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'thread.'")).count, 2)
	}

	func testOfflineDraft() {
		enterLaptop()
		tap("cloud.switch")
		tap("cloud.Studio PC")
		tap("home.message")
		XCTAssertTrue(app.buttons["电脑已断开，切换电脑"].waitForExistence(timeout: 4))
		XCTAssertFalse(app.buttons["发送消息"].isEnabled)
	}

	func testAccountIsolationAndDesktopSignIn() {
		enterLaptop()
		tap("cloud.account")
		tap("退出登录")
		tap("退出此账号")
		tap("体验演示")
		tap("login.Lin")
		XCTAssertTrue(app.buttons["demo.add"].waitForExistence(timeout: 5))
		XCTAssertFalse(app.buttons["cloud.usage"].exists)
		XCTAssertFalse(app.buttons["cloud.MacBook Pro"].exists)
		tap("demo.add")
		tap("cloud.Mac Studio")
		XCTAssertTrue(app.buttons["session.检查文档链接"].waitForExistence(timeout: 4))
		XCTAssertFalse(app.buttons["session.修复会话恢复问题"].exists)
	}
}
