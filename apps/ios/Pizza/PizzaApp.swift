import SwiftUI

@main
struct PizzaApp: App {
	@UIApplicationDelegateAdaptor(ApprovalNotifications.self) private var alerts
	@State private var cloud = CloudClient()
	@Environment(\.scenePhase) private var phase
	@State private var relay = DemoRelay()
	@AppStorage("darkMode") private var darkMode = false
	@AppStorage("followSystem") private var followSystem = true

	var body: some Scene {
		WindowGroup {
			Group {
				if cloud.user != nil {
					CloudView().id(cloud.navigation)
				} else if let connection = relay.connection {
					TabView {
						RootStack { HomeView() }
							.tabItem { Label("Home", systemImage: "house.fill") }
						RootStack { WorkspacesView() }
							.tabItem { Label("Workspaces", systemImage: "square.grid.2x2.fill") }
						RootStack { ActivityView() }
							.tabItem { Label("Activity", systemImage: "waveform.path.ecg") }
					}
					.environment(connection)
					.environment(connection.device)
					.id(connection.id)
				} else if let account = relay.account {
					ComputersView(account: account)
				} else {
					SignInView()
				}
			}
			.tint(.brand)
			.environment(relay)
			.environment(cloud)
			.environmentObject(alerts)
			.task {
				#if DEBUG
				if ProcessInfo.processInfo.arguments.contains("-PizzaUITest") { alerts.bind(cloud); return }
				#endif
				if relay.account == nil { cloud.restore() }
				alerts.bind(cloud)
			}
			.task(id: cloud.user?.id) { await alerts.refresh() }
			.onChange(of: cloud.selected != nil) {
				#if DEBUG
				if ProcessInfo.processInfo.arguments.contains("-PizzaUITest") { return }
				#endif
				if cloud.selected != nil && alerts.permission == .notDetermined {
					Task { await alerts.refresh(request: true) }
				}
			}
			.onChange(of: phase) {
				if phase == .background { cloud.disconnect() }
				if phase == .active { cloud.open(); Task { await alerts.refresh() } }
			}
			.preferredColorScheme(followSystem ? nil : (darkMode ? .dark : .light))
		}
	}
}

private struct RootStack<Content: View>: View {
	@ViewBuilder let content: () -> Content

	var body: some View {
		NavigationStack {
			content()
				.navigationDestination(for: Route.self) { route in
					switch route {
					case .chat(let id): ChatView(id: id)
					case .workspace(let workspace): WorkspaceView(workspace: workspace)
					}
				}
		}
	}
}

extension Color {
	static let brand = Color(uiColor: UIColor { traits in
		traits.userInterfaceStyle == .dark
			? UIColor(red: 1, green: 0.59, blue: 0.28, alpha: 1)
			: UIColor(red: 0.81, green: 0.29, blue: 0.055, alpha: 1)
	})
	static let canvas = Color(uiColor: .systemBackground)
	static let surface = Color(uiColor: .secondarySystemBackground)
	static let success = Color(uiColor: UIColor { traits in
		traits.userInterfaceStyle == .dark
			? UIColor(red: 0.19, green: 0.82, blue: 0.35, alpha: 1)
			: UIColor(red: 0.10, green: 0.50, blue: 0.22, alpha: 1)
	})
}

struct PrimaryButton: ButtonStyle {
	@Environment(\.isEnabled) private var enabled

	func makeBody(configuration: Configuration) -> some View {
		configuration.label
			.font(.subheadline.weight(.semibold))
			.padding(.horizontal, 18)
			.frame(minHeight: 44)
			.foregroundStyle(Color.canvas)
			.background(Color(uiColor: .label), in: Capsule())
			.opacity(enabled ? (configuration.isPressed ? 0.65 : 1) : 0.4)
	}
}
