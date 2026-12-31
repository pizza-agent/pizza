import XCTest

@MainActor
final class PizzaUITests: XCTestCase {
	private let app = XCUIApplication()

	override func setUpWithError() throws {
		continueAfterFailure = false
		app.launchArguments = ["-PizzaUITest", "-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
		app.launch()
	}

	private func capture(_ name: String) {
		let attachment = XCTAttachment(screenshot: app.screenshot())
		attachment.name = name
		attachment.lifetime = .keepAlways
		add(attachment)
	}

	private func enterLaptop() {
		app.buttons["体验演示"].tap()
		app.buttons["login.Tom"].tap()
		app.buttons["select.MacBook Pro"].tap()
	}

	func testLanguageChangeAndEnglishDemo() {
		XCTAssertTrue(app.buttons["体验演示"].waitForExistence(timeout: 5))
		app.terminate()
		app.launchArguments = ["-PizzaUITest", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
		app.launch()
		XCTAssertTrue(app.buttons["Try the Demo"].waitForExistence(timeout: 5))
		XCTAssertEqual(app.buttons["login.pizza"].label, "Sign In or Sign Up")
		XCTAssertEqual(app.descendants(matching: .any)["settings.language"].label, "Change App Language")
		capture("english-login")
		app.descendants(matching: .any)["settings.language"].tap()
		XCTAssertTrue(app.buttons["Open Settings"].waitForExistence(timeout: 3))
		app.buttons["Cancel"].tap()
		app.buttons["Try the Demo"].tap()
		app.buttons["login.Tom"].tap()
		app.buttons["select.MacBook Pro"].tap()
		XCTAssertTrue(app.buttons["Review Request"].waitForExistence(timeout: 5))
		capture("english-home")
		app.buttons["Review Request"].tap()
		let approve = app.buttons["Approve Once"]
		XCTAssertTrue(approve.waitForExistence(timeout: 3))
		capture("english-review")
		approve.tap()
		XCTAssertTrue(app.buttons["Review Request"].waitForNonExistence(timeout: 3))
		app.buttons["Message Pizza"].tap()
		app.buttons["Summarize tasks"].tap()
		let task = app.buttons["report.Speed up the website"]
		XCTAssertTrue(task.waitForExistence(timeout: 3))
		capture("english-summary")
		task.tap()
		app.buttons["Stop task"].tap()
		XCTAssertTrue(app.staticTexts["Task stopped"].waitForExistence(timeout: 3))
	}

	func testReviewAndHistory() {
		enterLaptop()
		let review = app.buttons["查看并确认"]
		XCTAssertTrue(review.waitForExistence(timeout: 5))
		capture("home")
		review.tap()
		let approve = app.buttons["允许一次"]
		XCTAssertTrue(approve.waitForExistence(timeout: 3))
		capture("review")
		approve.tap()
		XCTAssertTrue(review.waitForNonExistence(timeout: 3))
		app.tabBars.buttons["动态"].tap()
		app.buttons["审批记录"].tap()
		XCTAssertTrue(app.buttons.containing(NSPredicate(format: "label CONTAINS '已批准本次推送'")).firstMatch.exists)
		capture("activity")
	}

	func testChatAndBranch() {
		enterLaptop()
		let session = app.buttons["approval.session"]
		XCTAssertTrue(session.waitForExistence(timeout: 5))
		session.tap()
		XCTAssertTrue(app.buttons["创建分支"].waitForExistence(timeout: 3))
		capture("chat")
		app.buttons["查看并确认"].tap()
		app.buttons["拒绝"].tap()
		XCTAssertTrue(app.staticTexts["已拒绝推送，保留本地提交"].waitForExistence(timeout: 3))
		app.buttons["创建分支"].tap()
		app.buttons.containing(NSPredicate(format: "label CONTAINS '重启后'")).firstMatch.tap()
		XCTAssertTrue(app.staticTexts["已从历史消息创建分支"].waitForExistence(timeout: 3))
		XCTAssertFalse(app.buttons["查看并确认"].exists)
		let field = app.descendants(matching: .any)["composer"]
		field.tap()
		app.typeText("Check the tests")
		app.buttons["发送消息"].tap()
		XCTAssertTrue(app.staticTexts["Check the tests"].exists)
	}

	func testMainAgentAndWorkspaces() {
		enterLaptop()
		app.buttons["给 Pizza 发消息"].tap()
		app.buttons["汇总任务进度"].tap()
		let task = app.buttons["report.优化官网首屏加载"]
		XCTAssertTrue(task.waitForExistence(timeout: 3))
		capture("assistant")
		task.tap()
		app.buttons["停止任务"].tap()
		XCTAssertTrue(app.staticTexts["已停止任务"].waitForExistence(timeout: 3))
		app.navigationBars.buttons.firstMatch.tap()
		app.navigationBars.buttons.firstMatch.tap()
		app.tabBars.buttons["工作区"].tap()
		XCTAssertTrue(app.navigationBars["工作区"].waitForExistence(timeout: 3))
		capture("workspaces")
	}

	func testOfflineReview() {
		enterLaptop()
		app.buttons["computers"].tap()
		app.buttons["账号与设置"].tap()
		let offline = app.switches["模拟离线"]
		XCTAssertTrue(offline.waitForExistence(timeout: 3))
		offline.switches.firstMatch.tap()
		app.navigationBars.buttons.firstMatch.tap()
		app.buttons["select.MacBook Pro"].tap()
		app.buttons["查看并确认"].tap()
		let approve = app.buttons["允许一次"]
		XCTAssertTrue(approve.waitForExistence(timeout: 3))
		XCTAssertFalse(approve.isEnabled)
		XCTAssertFalse(app.buttons["拒绝"].isEnabled)
	}

	func testSwitchComputers() {
		XCTAssertTrue(app.buttons["login.pizza"].waitForExistence(timeout: 5))
		capture("login")
		app.buttons["体验演示"].tap()
		app.buttons["login.Tom"].tap()
		XCTAssertTrue(app.buttons["select.MacBook Pro"].waitForExistence(timeout: 3))
		capture("directory")
		app.buttons["select.MacBook Pro"].tap()
		app.buttons["computers"].tap()
		XCTAssertTrue(app.buttons["select.Mac mini"].waitForExistence(timeout: 3))
		capture("switcher")
		app.buttons["select.Mac mini"].tap()
		let build = app.buttons["session.构建 macOS 安装包"]
		XCTAssertTrue(build.waitForExistence(timeout: 3))
		XCTAssertFalse(app.buttons["查看并确认"].exists)
		capture("mini")
		build.tap()
		app.buttons["停止任务"].tap()
		app.buttons["computers"].tap()
		app.buttons["select.MacBook Pro"].tap()
		XCTAssertTrue(app.buttons["查看并确认"].waitForExistence(timeout: 3))
		XCTAssertFalse(build.exists)
		app.buttons["computers"].tap()
		app.buttons["select.Mac mini"].tap()
		XCTAssertTrue(build.waitForExistence(timeout: 3))
		build.tap()
		XCTAssertTrue(app.staticTexts["已停止任务"].waitForExistence(timeout: 3))
	}

	func testAccountIsolationAndDesktopSignIn() {
		enterLaptop()
		app.buttons["computers"].tap()
		app.buttons["账号与设置"].tap()
		app.buttons["退出登录"].tap()
		app.buttons["退出此账号"].tap()
		let demo = app.buttons["体验演示"]
		let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hittable == true"), object: demo)
		wait(for: [ready], timeout: 4)
		demo.tap()
		app.buttons["login.Lin"].tap()
		XCTAssertTrue(app.staticTexts["还没有电脑登录"].waitForExistence(timeout: 3))
		XCTAssertFalse(app.buttons["select.MacBook Pro"].exists)
		app.buttons["添加电脑"].tap()
		app.buttons["模拟 Mac Studio 登录"].tap()
		app.buttons["select.Mac Studio"].tap()
		XCTAssertTrue(app.buttons["session.检查文档链接"].waitForExistence(timeout: 3))
		XCTAssertFalse(app.buttons["查看并确认"].exists)
	}
}
