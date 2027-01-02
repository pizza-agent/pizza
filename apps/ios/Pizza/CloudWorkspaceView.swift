import SwiftUI

struct WorkspaceSidebar: View {
	@Environment(CloudClient.self) private var cloud
	@State private var filter = BrowserFilter()
	let close: () -> Void
	let openActivity: () -> Void

	var body: some View {
		let tasks = Dictionary(grouping: cloud.tasks, by: { $0.project?.id })
		let counts = Dictionary(grouping: cloud.workspaces, by: \.name).mapValues(\.count)
		let term = filter.term
		let projects = cloud.workspaces.filter { project in
			term.isEmpty || project.name.localizedCaseInsensitiveContains(term) ||
				(tasks[project.id] ?? []).contains { $0.title.localizedCaseInsensitiveContains(term) }
		}
		VStack(spacing: 0) {
			Button(action: close) {
				HStack(spacing: 10) {
					PizzaPet(smiling: cloud.chat?.running == true).frame(width: 40, height: 40)
					VStack(alignment: .leading, spacing: 2) {
						Text("Pizza").font(.system(.headline, design: .monospaced))
						Text("Global assistant").font(.footnote).foregroundStyle(.secondary)
					}
					Spacer()
					Image(systemName: "checkmark").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
				}
				.padding(.horizontal, 12).padding(.vertical, 10)
				.background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 13))
			}.accessibilityIdentifier("project.main")
			if filter.searching {
				BrowserSearch(prompt: "Search workspaces", query: $filter.query, cancel: { filter = BrowserFilter() })
					.padding(.vertical, 10).padding(.horizontal, 4)
			} else {
				HStack {
					Text("Workspaces").font(.subheadline.weight(.medium)).foregroundStyle(.secondary)
					Spacer()
					Button { filter.searching = true } label: {
						Image(systemName: "magnifyingglass").frame(width: 44, height: 44).contentShape(Rectangle())
					}.accessibilityLabel("Search workspaces").accessibilityIdentifier("browser.search")
				}.padding(.leading, 13).padding(.top, 12)
			}
			ScrollView {
				LazyVStack(spacing: 0) {
					if projects.isEmpty {
						if !term.isEmpty { ContentUnavailableView.search(text: term) }
						else {
							Text("Open a local project in Pizza on your computer to see it here.")
								.font(.subheadline).foregroundStyle(.secondary).padding(12)
						}
					}
					ForEach(projects) { project in
						let items = tasks[project.id] ?? []
						let repeated = (counts[project.name] ?? 0) > 1
						if term.isEmpty || project.name.localizedCaseInsensitiveContains(term) {
							projectRow(project, tasks: items, repeated: repeated)
						} else {
							ForEach(items.filter { $0.title.localizedCaseInsensitiveContains(term) }) { match in
								projectRow(project, tasks: [match], repeated: repeated, session: match.threadID)
							}
						}
					}
				}
			}
			.scrollDismissesKeyboard(.interactively)
			.refreshable { await cloud.refresh() }
			Button(action: openActivity) {
				Label("Computer activity", systemImage: "waveform.path.ecg").frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
					.contentShape(Rectangle())
			}.padding(.horizontal, 12).accessibilityIdentifier("cloud.activity")
			Divider().padding(.horizontal, 10)
			AccountButton(compact: true).padding(.horizontal, 10).padding(.top, 6)
		}
		.buttonStyle(.plain)
		.padding(.horizontal, 13).padding(.vertical, 12)
		.background(Color.desk.ignoresSafeArea())
		.accessibilityAction(.escape, close)
	}

	private func projectRow(_ project: CloudWorkspace, tasks: [DeskItem], repeated: Bool, session: String? = nil) -> some View {
		let count = tasks.reduce(0) { $0 + $1.pending }
		let latest = tasks.first(where: { $0.pending > 0 }) ?? tasks.first(where: \.running) ?? tasks.first
		return Button {
			guard cloud.workspaces.contains(where: { $0.id == project.id }) else { return }
			close()
			cloud.visit(project, session: session)
		} label: {
			HStack(spacing: 10) {
				VStack(alignment: .leading, spacing: 4) {
					HStack {
						Text(verbatim: project.name).font(.body.weight(.medium)).lineLimit(2).truncationMode(.middle)
						if repeated {
							Text(verbatim: String(project.id.suffix(6))).font(.caption.monospaced()).foregroundStyle(.secondary)
						}
					}
					if let latest, latest.title != project.name {
						Text(verbatim: latest.title).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
					}
				}
				Spacer(minLength: 0)
				if count > 0 {
					Text("\(count) pending").font(.caption.weight(.medium)).foregroundStyle(Color.brand)
				} else if latest?.running == true {
					ConversationMark(running: true, pending: false, event: nil).accessibilityLabel("In progress")
				}
			}
			.padding(.horizontal, 13).padding(.vertical, 10)
			.frame(minHeight: 48).contentShape(Rectangle())
		}
		.accessibilityIdentifier(session.map { "match." + project.id + "." + $0 } ?? "project." + project.id)
		.disabled(!cloud.connected || cloud.waiting)
	}
}

struct ConversationHistory: View {
	@Environment(CloudClient.self) private var cloud
	@Environment(\.dismiss) private var dismiss
	@State private var query = ""
	@State private var creating = false
	@State private var branching = false

	var body: some View {
		NavigationStack {
			VStack(spacing: 0) {
				HStack(spacing: 8) {
					BrowserSearch(prompt: "Search conversations", query: $query)
					if let chat = cloud.chat, !chat.running, chat.messages.contains(where: { $0.role == "user" && $0.id != nil }) {
						Button { branching = true } label: {
							Image(systemName: "arrow.triangle.branch").frame(width: 44, height: 44)
						}.accessibilityLabel("Branch").accessibilityIdentifier("chat.branch")
					}
					Button { creating = true } label: {
						Image(systemName: "square.and.pencil").font(.title3).frame(width: 44, height: 44)
					}
					.accessibilityLabel("New Conversation").accessibilityIdentifier("cloud.create")
					.confirmationDialog("Create a new conversation?", isPresented: $creating, titleVisibility: .visible) {
						Button("New Conversation") { cloud.activate(nil); dismiss() }.accessibilityIdentifier("history.create")
					} message: { Text("Your computer will also switch to the new conversation.") }
				}.buttonStyle(.plain).padding(.horizontal, 18).padding(.bottom, 16)
				sessions
			}
			.disabled(!cloud.connected || cloud.chat == nil || cloud.waiting)
			.background(Color.desk)
			.navigationTitle(cloud.workspace?.name ?? "Pizza").navigationBarTitleDisplayMode(.inline)
			.navigationDestination(isPresented: $branching) {
				if let chat = cloud.chat { BranchPicker(chat: chat, close: { dismiss() }) }
			}
			.toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
		}
	}

	private var sessions: some View {
		let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
		let sessions = (cloud.chat?.sessions ?? []).filter { term.isEmpty || $0.label.localizedCaseInsensitiveContains(term) }
		let events = Dictionary(grouping: cloud.activity.filter { $0.workspaceId == cloud.workspace?.id }, by: \.sessionId)
		let fallback = term.isEmpty && cloud.chat != nil && cloud.chat?.sessions?.contains(where: { $0.id == cloud.chat?.sessionId }) != true
		return ScrollView {
			VStack(alignment: .leading, spacing: 16) {
				if !sessions.isEmpty || fallback {
					BrowserSection(title: "Conversations", count: sessions.count + (fallback ? 1 : 0)) {
						if fallback {
							Button("Current conversation") { dismiss() }
								.buttonStyle(BrowseRowStyle()).accessibilityIdentifier("thread.current")
							if !sessions.isEmpty { Divider().padding(.leading, 48) }
						}
						ForEach(sessions) { thread in
							let current = thread.id == cloud.chat?.sessionId
							Button {
								dismiss()
								if !current { cloud.visit(cloud.workspace, session: thread.id) }
							} label: {
								ConversationRow(title: thread.label, running: thread.running, pending: thread.pending > 0,
									event: events[thread.id]?.first, current: current)
							}
							.buttonStyle(BrowseRowStyle()).accessibilityIdentifier("thread." + thread.id)
							if thread.id != sessions.last?.id { Divider().padding(.leading, 48) }
						}
					}
				} else if !term.isEmpty {
					ContentUnavailableView.search(text: term)
				}
			}.padding(.horizontal, 16).padding(.bottom, 24)
		}.scrollDismissesKeyboard(.interactively)
	}
}
