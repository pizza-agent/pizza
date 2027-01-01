import SwiftUI
import UserNotifications

/// Routing hints only. The current authenticated relay snapshot supplies all review data.
struct ApprovalRoute: Decodable, Equatable, Sendable {
	let source: String
	let workspaceId: String?
	let sessionId: String
	let intentId: String

	static func read(_ notification: UNNotification) -> Self? {
		guard let raw = notification.request.content.userInfo["approval"] as? [String: Any],
			let data = try? JSONSerialization.data(withJSONObject: raw) else { return nil }
		return try? JSONDecoder().decode(Self.self, from: data)
	}
}

@MainActor
final class ApprovalNotifications: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate, ObservableObject {
	@Published private(set) var permission: UNAuthorizationStatus = .notDetermined
	@Published private(set) var enabled = false
	@Published private(set) var issue: String?
	private weak var client: CloudClient?
	private var deferred: ApprovalRoute?
	private var registration: Task<Void, Never>?

	func application(_ application: UIApplication,
		didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
		UNUserNotificationCenter.current().delegate = self
		return true
	}

	func bind(_ cloud: CloudClient) {
		client = cloud
		if let deferred, cloud.user != nil { cloud.openApproval(deferred) }
		deferred = nil
	}

	func refresh(request: Bool = false) async {
		guard let client, !client.isDemo, let account = client.user?.id else {
			registration?.cancel()
			enabled = false
			issue = nil
			UNUserNotificationCenter.current().removeAllDeliveredNotifications()
			return
		}
		let center = UNUserNotificationCenter.current()
		var status = await center.notificationSettings().authorizationStatus
		if request && status == .notDetermined {
			_ = try? await center.requestAuthorization(options: [.alert, .sound])
			status = await center.notificationSettings().authorizationStatus
		}
		guard account == client.user?.id, !Task.isCancelled else { return }
		permission = status
		if status == .authorized || status == .provisional || status == .ephemeral {
			issue = nil
			UIApplication.shared.registerForRemoteNotifications()
		} else {
			enabled = false
			registration?.cancel()
			if status == .denied { _ = try? await client.registerPush(nil, environment: Self.environment) }
		}
	}

	// The signing profile determines the APNs environment, including Release
	// builds installed from Xcode. App Store builds have no embedded profile.
	private static var environment: String {
		#if targetEnvironment(simulator)
		return "sandbox"
		#else
		if let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
			let data = try? Data(contentsOf: url),
			let start = data.range(of: Data("<?xml".utf8))?.lowerBound,
			let end = data.range(of: Data("</plist>".utf8), in: start..<data.endIndex)?.upperBound,
			let profile = try? PropertyListSerialization.propertyList(from: data[start..<end], format: nil) as? [String: Any],
			let entitlements = profile["Entitlements"] as? [String: Any],
			entitlements["aps-environment"] as? String == "development" { return "sandbox" }
		return "production"
		#endif
	}

	func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
		guard let client, !client.isDemo, let account = client.user?.id, permission != .denied else { return }
		let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
		registration?.cancel()
		registration = Task {
			do {
				let ready = try await client.registerPush(hex, environment: Self.environment)
				guard !Task.isCancelled, client.user?.id == account else { return }
				enabled = ready
				issue = ready ? nil : String(localized: "Push notifications are unavailable. You’ll still see approval requests while Pizza is open.")
			} catch {
				guard !Task.isCancelled, client.user?.id == account else { return }
				enabled = false
				issue = String(localized: "Couldn’t connect to the notification service. Try again later.")
			}
		}
	}

	func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
		enabled = false
		issue = String(localized: "Couldn’t register for push notifications. Check your connection and notification settings.")
	}

	nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
		withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
		if let route = ApprovalRoute.read(notification) {
			Task { @MainActor in self.client?.showAlert(route) }
		}
		// The live relay and APNs can both arrive while in the foreground.
		completionHandler([])
	}

	nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
		withCompletionHandler completionHandler: @escaping () -> Void) {
		if response.actionIdentifier == UNNotificationDefaultActionIdentifier,
			let route = ApprovalRoute.read(response.notification) {
			Task { @MainActor in
				if let client = self.client { client.openApproval(route) }
				else { self.deferred = route }
			}
		}
		completionHandler()
	}
}

struct NotificationSettings: View {
	@EnvironmentObject private var alerts: ApprovalNotifications
	@Environment(\.dismiss) private var dismiss
	@Environment(\.openURL) private var openURL

	private var actionTitle: String {
		if alerts.permission == .denied || alerts.enabled { return String(localized: "Open Notification Settings") }
		if alerts.permission == .notDetermined { return String(localized: "Allow Notifications") }
		return String(localized: "Reconnect")
	}

	var body: some View {
		VStack(spacing: 18) {
			Image(systemName: alerts.enabled ? "bell.badge.fill" : "bell")
				.font(.system(size: 28)).foregroundStyle(Color.brand)
				.frame(width: 64, height: 64).background(Color.brand.opacity(0.1), in: Circle())
			Text(alerts.enabled ? String(localized: "Approval notifications are on") : String(localized: "Approval notifications"))
				.font(.title2.bold()).multilineTextAlignment(.center)
			Text(alerts.issue ?? String(localized: "Get approval requests on your Lock Screen. Tap a notification to review it in Pizza. Commands and file contents stay in the app."))
				.font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center).lineSpacing(4)
			Button {
				if alerts.permission == .denied || alerts.enabled {
					if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
				} else {
					Task { await alerts.refresh(request: true) }
				}
			} label: {
				Text(actionTitle)
			}.buttonStyle(PrimaryButton())
			Button("Done") { dismiss() }.font(.subheadline)
		}
		.padding(24).presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
	}
}
