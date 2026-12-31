import SwiftUI

struct WorkspaceIcon: View {
	let workspace: Workspace

	var body: some View {
		switch workspace {
		case .main: PizzaPet().frame(width: 46, height: 46)
		case .runtime: icon("chevron.left.forwardslash.chevron.right", .indigo)
		case .site: icon("globe", .blue)
		case .monitor: icon("waveform.path.ecg", .teal)
		case .builds: icon("shippingbox", .orange)
		}
	}

	private func icon(_ name: String, _ color: Color) -> some View {
		Image(systemName: name)
			.font(.system(size: 20, weight: .semibold))
			.foregroundStyle(color)
			.frame(width: 44, height: 44)
			.background(color.opacity(0.11), in: RoundedRectangle(cornerRadius: 14))
	}
}

struct SessionRow: View {
	@Environment(DemoStore.self) private var store
	let session: Session

	var body: some View {
		if let last = store.localEvents(session).last {
			NavigationLink(value: Route.chat(session.id)) {
				HStack(spacing: 13) {
					WorkspaceIcon(workspace: session.workspace)
					VStack(alignment: .leading, spacing: 6) {
						HStack(alignment: .firstTextBaseline) {
							Text(session.title).font(.body.weight(.semibold)).lineLimit(1)
							Spacer(minLength: 0)
							RelativeTime(date: last.time)
						}
						HStack(spacing: 6) {
							Text(session.workspace.rawValue)
							Text("·")
							switch last.body {
							case .running:
								Image(systemName: "waveform").font(.caption.bold()).foregroundStyle(Color.success)
								Text(last.summary).foregroundStyle(Color.success)
							case .approval:
								Text("Waiting for approval").foregroundStyle(Color.brand)
							case .assistant:
								Text("Completed")
							default:
								Text(last.summary)
							}
						}
						.font(.subheadline)
						.foregroundStyle(.secondary)
						.lineLimit(1)
					}
				}
				.padding(.vertical, 12)
				.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			.accessibilityIdentifier("session.\(session.title)")
		}
	}
}

struct RelativeTime: View {
	let date: Date

	var body: some View {
		TimelineView(.periodic(from: date, by: 60)) { context in
			let minutes = Int(context.date.timeIntervalSince(date) / 60)
			if minutes < 1 {
				Text("Just now")
			} else if minutes < 60 {
				Text("\(minutes) min ago")
			} else {
				Text(date, format: .relative(presentation: .named))
			}
		}
		.foregroundStyle(.secondary)
		.font(.caption)
		.fixedSize()
	}
}

struct WorkspacesView: View {
	@Environment(DemoStore.self) private var store
	@State private var query = ""

	var body: some View {
		List {
			if query.isEmpty {
				Section {
					NavigationLink(value: Route.chat(store.main.id)) {
						HStack(spacing: 10) {
							WorkspaceIcon(workspace: .main)
							VStack(alignment: .leading, spacing: 3) {
								Text("Pizza").font(.headline)
								Text("Main Assistant").font(.subheadline).foregroundStyle(.secondary)
							}
						}
					}
				}
				Section("Projects") {
					ForEach(store.projects) { workspace in
						NavigationLink(value: Route.workspace(workspace)) {
							HStack(spacing: 12) {
								WorkspaceIcon(workspace: workspace)
								VStack(alignment: .leading, spacing: 4) {
									Text(workspace.rawValue).font(.headline)
									Text(workspace.location).font(.subheadline).foregroundStyle(.secondary)
								}
								Spacer()
								Text("\(store.recent.filter { $0.workspace == workspace }.count)")
									.font(.subheadline).foregroundStyle(.secondary)
							}
							.padding(.vertical, 6)
						}
					}
				}
			} else {
				let results = store.recent.filter {
					$0.title.localizedCaseInsensitiveContains(query) ||
					$0.workspace.rawValue.localizedCaseInsensitiveContains(query)
				}
				if results.isEmpty {
					ContentUnavailableView("No matching conversations", systemImage: "magnifyingglass")
				}
				ForEach(results) { SessionRow(session: $0) }
			}
		}
		.navigationTitle("Workspaces")
		.toolbar { ComputerButton() }
		.searchable(text: $query, prompt: "Search projects or conversations")
	}
}

struct WorkspaceView: View {
	@Environment(DemoStore.self) private var store
	let workspace: Workspace

	var body: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: 8) {
				Label(workspace.location, systemImage: "folder").foregroundStyle(.secondary)
				Text("Conversations").font(.title3.bold()).padding(.top, 22)
				ForEach(store.recent.filter { $0.workspace == workspace }) { session in
					SessionRow(session: session)
				}
			}
			.padding(20)
		}
		.navigationTitle(workspace.rawValue)
	}
}

struct ActivityView: View {
	@Environment(DemoStore.self) private var store
	@State private var approvalsOnly = false

	var body: some View {
		ScrollView {
			LazyVStack(alignment: .leading, spacing: 0) {
				Picker("Event type", selection: $approvalsOnly) {
					Text("All activity").tag(false)
					Text("Approvals").tag(true)
				}
				.pickerStyle(.segmented).padding(.bottom, 22)
				ForEach(store.events.reversed()) { event in
					if let session = store.session(event.session),
						!approvalsOnly || event.isReview {
						NavigationLink(value: Route.chat(session.id)) {
							HStack(alignment: .top, spacing: 12) {
								VStack(spacing: 5) {
									Image(systemName: event.symbol)
										.font(.subheadline.weight(.semibold))
										.foregroundStyle(event.isReview ? Color.brand : .secondary)
										.frame(width: 32, height: 32)
										.background(event.isReview ? .orange.opacity(0.12) : .surface, in: Circle())
									Rectangle().fill(.quaternary).frame(width: 1)
								}
								VStack(alignment: .leading, spacing: 6) {
									HStack {
										Text(session.workspace.rawValue).font(.subheadline.bold())
										Spacer()
										RelativeTime(date: event.time)
									}
									Text(event.summary).lineLimit(2).multilineTextAlignment(.leading)
									Text(session.title).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
								}
								.padding(.bottom, 26)
							}
							.contentShape(Rectangle())
						}
						.buttonStyle(.plain)
					}
				}
			}
			.padding(20)
		}
		.navigationTitle("Activity")
		.toolbar { ComputerButton() }
	}
}

private extension SessionEvent {
	var isReview: Bool {
		switch body {
		case .approval, .decision: true
		default: false
		}
	}

	var symbol: String {
		switch body {
		case .approval: "hand.raised"
		case .decision(_, let allowed): allowed ? "checkmark" : "xmark"
		case .command: "terminal"
		case .changes: "doc.text"
		case .running: "waveform"
		case .stopped: "stop.fill"
		case .fork: "arrow.triangle.branch"
		case .user: "person"
		case .assistant, .report: "bubble.left"
		}
	}
}
