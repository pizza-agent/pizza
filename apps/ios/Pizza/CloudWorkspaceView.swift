import SwiftUI

struct CloudWorkspaceView: View {
	@Environment(CloudClient.self) private var cloud
	@Environment(\.dismiss) private var dismiss
	@State private var filter = BrowserFilter()
	@State private var pickerQuery = ""
	@State var showSessions: Bool
	var embedded = false

	@ViewBuilder var body: some View {
		if embedded {
			VStack(alignment: .leading, spacing: 0) {
				if showSessions {
					Text(verbatim: cloud.workspaceName).font(.largeTitle.bold()).lineLimit(2)
						.truncationMode(.middle).padding(.horizontal, 20).padding(.bottom, 12)
					search
				} else {
					BrowserHeading(title: "Workspaces", prompt: "Search workspaces", filter: $filter)
				}
				pages
			}.background(Color.desk)
		} else { picker }
	}

	@ViewBuilder private var pages: some View {
		if cloud.supportsWorkspaces {
			if showSessions {
				if cloud.unavailable {
					ContentUnavailableView("Can’t open this workspace", systemImage: "folder.badge.questionmark",
						description: Text("Check that the project is still available on your computer or switch workspaces."))
					Button("Try Again") { cloud.select(cloud.selected, workspace: cloud.workspace) }.frame(maxWidth: .infinity)
				} else if cloud.chat == nil && cloud.connected {
					ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
				} else { sessions }
			} else { projects }
		} else if cloud.chat == nil && cloud.connected && !cloud.unavailable {
			ProgressView("Loading workspaces…").frame(maxWidth: .infinity, maxHeight: .infinity)
		} else {
			ContentUnavailableView {
				Label("Workspaces unavailable", systemImage: "desktopcomputer")
			} description: {
				Text(cloud.connected ? String(localized: "Update Pizza on your computer and reconnect.") : String(localized: "Check your computer’s connection."))
			}
		}
	}

	private var picker: some View {
		NavigationStack {
			VStack(spacing: 0) {
				if cloud.supportsWorkspaces {
					Picker("Browse", selection: $showSessions) {
						Text("Workspaces").tag(false)
						Text("Conversations").tag(true)
					}.pickerStyle(.segmented).padding(.horizontal, 20).padding(.bottom, 8)
				}
				search
				pages
			}
			.onChange(of: showSessions) { pickerQuery = "" }
			.background(Color.desk)
			.navigationTitle(showSessions ? cloud.workspaceName : cloud.selected?.name ?? "Pizza")
			.navigationBarTitleDisplayMode(.inline)
			.toolbar {
				ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
			}
		}
	}

	private var search: some View {
		HStack(spacing: 12) {
			BrowserSearch(prompt: showSessions ? "Search conversations" : "Search workspaces", query: $pickerQuery)
			if showSessions && cloud.supportsWorkspaces { newConversation }
		}.padding(.horizontal, 18).padding(.bottom, 18)
	}

	private var projects: some View {
		let term = embedded ? filter.term : pickerQuery.trimmingCharacters(in: .whitespacesAndNewlines)
		let main = String(localized: "Main Assistant")
		let includeMain = term.isEmpty || main.localizedCaseInsensitiveContains(term)
		let matches = cloud.workspaces.filter { term.isEmpty || $0.name.localizedCaseInsensitiveContains(term) }
		let tasks = Dictionary(grouping: cloud.tasks, by: { $0.project?.id })
		let counts = Dictionary(grouping: cloud.workspaces, by: \.name).mapValues(\.count)
		return ScrollView {
			VStack(alignment: .leading, spacing: 22) {
				if includeMain {
					projectRow(nil, tasks: tasks[nil] ?? [])
						.background(Color.paper, in: RoundedRectangle(cornerRadius: 20))
				}
				if !matches.isEmpty {
					BrowserSection(title: "Local workspaces", count: matches.count) {
						ForEach(matches) { project in
							projectRow(project, tasks: tasks[project.id] ?? [], repeated: (counts[project.name] ?? 0) > 1)
							if matches.last?.id != project.id { Divider().padding(.leading, 70) }
						}
					}
				} else if term.isEmpty {
					Text("Open a local project in Pizza on your computer to see it here.")
						.font(.subheadline).foregroundStyle(.secondary).padding(.horizontal, 5)
				} else if !includeMain {
					ContentUnavailableView.search(text: term)
				}
			}.padding(.horizontal, 16).padding(.bottom, 24)
		}
		.scrollDismissesKeyboard(.interactively)
		.refreshable { await cloud.refresh() }
	}

	private func projectRow(_ project: CloudWorkspace?, tasks: [DeskItem], repeated: Bool = false) -> some View {
		let current = cloud.workspace?.id == project?.id
		let count = tasks.reduce(0) { $0 + $1.pending }
		let latest = tasks.first(where: { $0.pending > 0 }) ?? tasks.first(where: \.running) ?? tasks.first
		let name = project?.name ?? String(localized: "Main Assistant")
		return Button {
			if embedded {
				cloud.visit(project, list: true)
			} else {
				if !current { cloud.select(cloud.selected, workspace: project) }
				dismiss()
			}
		} label: {
			HStack(spacing: 14) {
				if let project {
					ProjectFolder(name: project.name)
				} else {
					PizzaPet().frame(width: 40, height: 40)
				}
				VStack(alignment: .leading, spacing: 5) {
					HStack(alignment: .firstTextBaseline, spacing: 6) {
						Text(verbatim: name).font(.body.weight(.semibold)).lineLimit(2).truncationMode(.middle)
						if repeated, let project {
							Text(String(project.id.suffix(6))).font(.caption.monospaced()).foregroundStyle(.secondary)
						}
					}
					if let latest, latest.title != name && (project != nil || latest.title != "Pizza") {
						Text(verbatim: latest.title).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
					} else if project == nil {
						Text("Across this computer’s workspaces").font(.subheadline).foregroundStyle(.secondary)
					}
				}
				Spacer(minLength: 0)
				if count > 0 {
					Text("\(count) pending").font(.footnote.weight(.medium)).foregroundStyle(Color.brand)
				} else if latest?.running == true {
					ConversationMark(running: true, pending: false, event: nil).accessibilityLabel("In progress")
				} else if let date = latest?.event?.date {
					BrowserTime(date: date)
				}
				if current && !embedded {
					Image(systemName: "checkmark").foregroundStyle(Color.brand).fontWeight(.semibold)
				} else if embedded {
					Image(systemName: "chevron.right").font(.caption.weight(.bold)).foregroundStyle(.tertiary)
				}
			}.frame(minHeight: 46)
		}
		.buttonStyle(BrowseRowStyle())
		.accessibilityIdentifier("project." + (project?.id ?? "main"))
		.disabled(!cloud.connected || cloud.waiting)
	}

	private var sessions: some View {
		let term = pickerQuery.trimmingCharacters(in: .whitespacesAndNewlines)
		let sessions = (cloud.chat?.sessions ?? []).filter { term.isEmpty || $0.label.localizedCaseInsensitiveContains(term) }
		let events = Dictionary(grouping: cloud.activity.filter { $0.workspaceId == cloud.workspace?.id }, by: \.sessionId)
		let fallback = term.isEmpty && cloud.chat != nil && cloud.chat?.sessions?.contains(where: { $0.id == cloud.chat?.sessionId }) != true
		return ScrollView {
			VStack(alignment: .leading, spacing: 16) {
				if !sessions.isEmpty || fallback {
					BrowserSection(title: "Conversations", count: sessions.count + (fallback ? 1 : 0)) {
						if fallback {
							Button("Current conversation") {
								if embedded { cloud.path.append(.chat) } else { dismiss() }
							}.buttonStyle(BrowseRowStyle()).accessibilityIdentifier("thread.current")
							if !sessions.isEmpty { Divider().padding(.leading, 48) }
						}
						ForEach(sessions) { thread in
							let current = thread.id == cloud.chat?.sessionId
							Button {
								if !current { cloud.activate(thread) }
								if embedded { cloud.path.append(.chat) } else { dismiss() }
							} label: {
								ConversationRow(title: thread.label, running: thread.running, pending: thread.pending > 0,
									event: events[thread.id]?.first, current: current)
							}
							.buttonStyle(BrowseRowStyle()).accessibilityIdentifier("thread." + thread.id)
							if thread.id != sessions.last?.id { Divider().padding(.leading, 48) }
						}
					}
					Text("Opening or creating a conversation also switches it on your computer.")
						.font(.footnote).foregroundStyle(.secondary).padding(.horizontal, 5)
				} else if !term.isEmpty {
					ContentUnavailableView.search(text: term)
				}
			}.padding(.horizontal, 16).padding(.bottom, 24)
		}
		.scrollDismissesKeyboard(.interactively)
		.disabled(!cloud.connected || cloud.chat == nil || cloud.waiting)
	}

	private var newConversation: some View {
		Button {
			cloud.activate(nil)
			if embedded { cloud.path.append(.chat) } else { dismiss() }
		} label: {
			Image(systemName: "plus").font(.body.weight(.semibold))
				.foregroundStyle(Color.canvas)
				.frame(width: 44, height: 44).background(Color.primary, in: Circle())
		}
		.buttonStyle(.plain).accessibilityLabel("New Conversation").accessibilityIdentifier("cloud.create")
		.disabled(!cloud.connected || cloud.chat == nil || cloud.waiting)
	}
}

private struct ProjectFolder: View {
	let name: String

	// Keep the same folder color when the user searches or reorders the list.
	private var tint: Color {
		let colors: [Color] = [.indigo, .teal, .orange, .blue, .purple, .mint]
		let index = name.utf8.reduce(0) { ($0 * 31 + Int($1)) % colors.count }
		return colors[index]
	}

	var body: some View {
		Image(systemName: "folder.fill")
			.font(.system(size: 34)).foregroundStyle(tint.gradient)
			.frame(width: 40, height: 40)
			.accessibilityHidden(true)
	}
}
