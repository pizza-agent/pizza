import SwiftUI

let headerColor = Color(uiColor: UIColor { traits in
	traits.userInterfaceStyle == .dark
		? UIColor(red: 0.14, green: 0.12, blue: 0.10, alpha: 1)
		: UIColor(red: 1, green: 0.971, blue: 0.913, alpha: 1)
})

struct HomeView: View {
	@Environment(CloudClient.self) private var cloud
	@State private var expanded = false
	@State private var filter = BrowserFilter()

	var body: some View {
		let term = filter.term
		let tasks = cloud.tasks.filter { term.isEmpty || $0.title.localizedCaseInsensitiveContains(term)
			|| $0.workspaceName.localizedCaseInsensitiveContains(term) }
		let active = tasks.filter { $0.pending > 0 } + tasks.filter { $0.running && $0.pending == 0 }
		let recent = tasks.filter { !$0.running && $0.pending == 0 }
		VStack(spacing: 0) {
			BrowserHeading(title: "Conversations", prompt: "Search conversations or workspaces", filter: $filter)
			ScrollView {
				VStack(alignment: .leading, spacing: 24) {
					if !cloud.connected {
						Text("Last synced conversations").font(.subheadline).foregroundStyle(.secondary)
					}
					if !active.isEmpty { group("In progress", tasks: active) }
					if !recent.isEmpty {
						group("Recent", tasks: recent, expandable: !filter.searching && recent.count > 6)
					}
					if tasks.isEmpty {
						if !term.isEmpty {
							ContentUnavailableView.search(text: term)
						} else if cloud.chat == nil && cloud.connected && !cloud.unavailable {
							ProgressView().frame(maxWidth: .infinity).padding(48)
						} else {
							ContentUnavailableView("No conversations yet", systemImage: "bubble.left.and.bubble.right",
								description: Text("Your conversations on this computer will appear here."))
						}
					}
				}
				.padding(.horizontal, 16).padding(.bottom, 24)
			}
			.scrollDismissesKeyboard(.interactively)
			.refreshable { await cloud.refresh() }
			if !filter.searching {
				Button { cloud.visit(nil) } label: {
					Label("Message Pizza", systemImage: "square.and.pencil")
						.font(.body.weight(.semibold)).foregroundStyle(Color.canvas)
						.padding(.horizontal, 22).frame(minHeight: 50)
						.background(Color.primary, in: Capsule())
				}
				.buttonStyle(.plain).accessibilityIdentifier("home.message")
				.disabled(cloud.waiting || (!cloud.connected && cloud.workspace != nil))
				.padding(.vertical, 12)
			}
		}
		.background(Color.desk)
		.task { await cloud.refreshUsageIfNeeded() }
	}

	private func group(_ label: LocalizedStringKey, tasks: [DeskItem], expandable: Bool = false) -> some View {
		let visible = tasks.prefix(expandable && !expanded ? 6 : tasks.count)
		return BrowserSection(title: label, count: tasks.count) {
			ForEach(visible) { task in
				Button {
					cloud.visit(task.project, session: task.threadID, reviewPending: task.pending > 0,
								list: task.threadID == nil && task.pending == 0)
				} label: { TaskRow(item: task, grouped: true) }
				.buttonStyle(BrowseRowStyle())
				.accessibilityIdentifier("session." + task.title)
				.disabled(cloud.waiting || (!cloud.connected && cloud.workspace?.id != task.project?.id))
				if visible.last?.id != task.id || expandable { Divider().padding(.leading, 48) }
			}
			if expandable {
				Button(expanded ? "Show Less" : "Show All") { expanded.toggle() }
					.font(.subheadline.weight(.medium)).frame(maxWidth: .infinity, minHeight: 46)
			}
		}
	}
}

struct Tablecloth: View {
	var body: some View {
		Canvas { c, size in
			for row in 0..<5 {
				for col in 0...Int(size.width / 20) where (row + col).isMultiple(of: 2) {
					c.fill(Path(CGRect(x: CGFloat(col * 20), y: CGFloat(row * 12), width: 20, height: 12)), with: .color(.orange.opacity(0.10)))
				}
			}
		}
		.frame(height: 60)
		.mask(LinearGradient(colors: [.clear, .black, .clear], startPoint: .top, endPoint: .bottom))
	}
}
