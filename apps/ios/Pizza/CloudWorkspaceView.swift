import SwiftUI

struct CloudWorkspaceView: View {
	@Environment(CloudClient.self) private var cloud
	@Environment(\.dismiss) private var dismiss
	@State private var query = ""
	@State var showSessions: Bool
	var embedded = false

	@ViewBuilder var body: some View {
		if embedded {
			VStack(alignment: .leading, spacing: 0) {
				Text(showSessions ? cloud.workspaceName : String(localized: "Workspaces"))
					.font(.largeTitle.bold()).padding(.horizontal, 22).padding(.bottom, 2)
				pages
			}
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
				pages
			}
			.background(Color.surface)
			.navigationTitle(cloud.selected?.name ?? "Pizza")
			.navigationBarTitleDisplayMode(.inline)
			.toolbar {
				ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
			}
		}
	}

	private var projects: some View {
		List {
			Section {
				TextField("Search workspaces", text: $query).autocorrectionDisabled()
					.textInputAutocapitalization(.never)
				projectRow(nil)
			}
			Section {
				if cloud.workspaces.isEmpty {
					Text("Open a local project in Pizza on your computer to see it here.")
						.font(.subheadline).foregroundStyle(.secondary)
				} else {
					let matches = cloud.workspaces.filter { query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) }
					if matches.isEmpty { Text("No matching workspaces").foregroundStyle(.secondary) }
					ForEach(matches) { project in projectRow(project) }
				}
			} header: {
				Text("Local workspaces · \(cloud.workspaces.count)")
			} footer: {
				Text("Switching workspaces keeps other tasks running.")
			}
		}
		.listStyle(.plain)
		.disabled(!cloud.connected || cloud.waiting)
	}

	private func projectRow(_ project: CloudWorkspace?) -> some View {
		let current = cloud.workspace?.id == project?.id
		let repeated = project.map { item in cloud.workspaces.filter { $0.name == item.name }.count > 1 } ?? false
		return Button {
			if embedded {
				cloud.visit(project, list: true)
			} else {
				if !current { cloud.select(cloud.selected, workspace: project) }
				dismiss()
			}
		} label: {
			HStack(spacing: 13) {
				if project == nil {
					PizzaPet().frame(width: 40, height: 40)
				} else {
					Image(systemName: "folder.fill").font(.title3).foregroundStyle(Color.brand)
						.frame(width: 40, height: 40).background(Color.brand.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
				}
				VStack(alignment: .leading, spacing: 3) {
					Text(project?.name ?? String(localized: "Main Assistant")).font(.body.weight(.medium)).lineLimit(2)
					if repeated, let project { Text(String(project.id.suffix(6))).font(.caption.monospaced()).foregroundStyle(.secondary) }
				}
				Spacer()
				let count = project == nil ? cloud.mainPending : (project?.pending ?? 0)
				if count > 0 {
					Text("\(count) pending").font(.caption.bold()).foregroundStyle(Color.brand)
				}
				if let running = project?.running, running > count {
					Image(systemName: "waveform").foregroundStyle(Color.success).accessibilityLabel("In progress")
				}
				if current && !embedded { Image(systemName: "checkmark").foregroundStyle(Color.brand).fontWeight(.semibold) }
			}
			.padding(.vertical, 4).contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.accessibilityIdentifier("project." + (project?.id ?? "main"))
	}

	private var sessions: some View {
		List {
			Section {
				Button {
					cloud.activate(nil)
					if embedded { cloud.path.append(.chat) } else { dismiss() }
				} label: {
					Label("New Conversation", systemImage: "square.and.pencil").fontWeight(.medium)
				}.accessibilityIdentifier("cloud.create")
			}
			Section {
				if let chat = cloud.chat, chat.sessions?.contains(where: { $0.id == chat.sessionId }) != true {
					Button("Current conversation") {
						if embedded { cloud.path.append(.chat) } else { dismiss() }
					}.accessibilityIdentifier("thread.current")
				}
				ForEach(cloud.chat?.sessions ?? []) { thread in
					let current = thread.id == cloud.chat?.sessionId
					Button {
						if !current { cloud.activate(thread) }
						if embedded { cloud.path.append(.chat) } else { dismiss() }
					} label: {
						HStack(spacing: 12) {
							Image(systemName: current ? "checkmark.circle.fill" : "bubble.left")
								.foregroundStyle(current ? Color.brand : .secondary)
							Text(thread.label).lineLimit(2)
							Spacer()
							if thread.pending > 0 {
								Text("\(thread.pending) pending").foregroundStyle(Color.brand).font(.caption.bold())
							} else if thread.running {
								Image(systemName: "waveform").foregroundStyle(Color.success).accessibilityLabel("Processing")
							}
						}.padding(.vertical, 7).contentShape(Rectangle())
					}
					.buttonStyle(.plain).accessibilityIdentifier("thread." + thread.id)
				}
			} header: {
				Text(cloud.workspaceName)
			} footer: {
				Text("Shows up to 30 recent conversations, with running tasks first. Selecting or creating a conversation also switches it on your computer.")
			}
		}
		.listStyle(.plain)
		.disabled(!cloud.connected || cloud.chat == nil || cloud.waiting)
	}
}
