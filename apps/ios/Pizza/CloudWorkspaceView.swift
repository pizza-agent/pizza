import SwiftUI

struct CloudWorkspaceView: View {
	@Environment(CloudClient.self) private var cloud
	@Environment(\.dismiss) private var dismiss
	@State private var query = ""
	@State var showSessions: Bool

	var body: some View {
		NavigationStack {
			Group {
				if cloud.supportsWorkspaces {
					VStack(spacing: 0) {
						Picker("Browse", selection: $showSessions) {
							Text("Workspaces").tag(false)
							Text("Conversations").tag(true)
						}
						.pickerStyle(.segmented).padding(.horizontal, 20).padding(.bottom, 8)
						if showSessions { sessions } else { projects }
					}
				} else if cloud.chat == nil && cloud.connected && !cloud.unavailable {
					ProgressView("Loading workspaces…")
				} else {
					ContentUnavailableView {
						Label("Workspaces unavailable", systemImage: "desktopcomputer")
					} description: {
						Text(cloud.connected ? String(localized: "Update Pizza on your computer and reconnect.") : String(localized: "Check your computer’s connection."))
					}
				}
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
		.searchable(text: $query, prompt: "Search workspaces")
		.disabled(!cloud.connected || cloud.waiting)
	}

	private func projectRow(_ project: CloudWorkspace?) -> some View {
		let current = cloud.workspace?.id == project?.id
		let repeated = project.map { item in cloud.workspaces.filter { $0.name == item.name }.count > 1 } ?? false
		return Button {
			if !current { cloud.select(cloud.selected, workspace: project) }
			dismiss()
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
				if current { Image(systemName: "checkmark").foregroundStyle(Color.brand).fontWeight(.semibold) }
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
					dismiss()
				} label: {
					Label("New Conversation", systemImage: "square.and.pencil").fontWeight(.medium)
				}.accessibilityIdentifier("cloud.create")
			}
			Section {
				ForEach(cloud.chat?.sessions ?? []) { thread in
					let current = thread.id == cloud.chat?.sessionId
					Button {
						if !current { cloud.activate(thread) }
						dismiss()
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
		.disabled(!cloud.connected || cloud.chat == nil || cloud.waiting)
	}
}

struct CloudReview: View {
	@Environment(CloudClient.self) private var cloud
	@Environment(\.dismiss) private var dismiss
	let approval: CloudApproval
	@State private var confirming = false
	@State private var showSharing = false

	private var risk: String {
		switch approval.risk {
		case "safe": String(localized: "Low risk")
		case "moderate": String(localized: "Medium risk")
		default: String(localized: "High risk")
		}
	}

	var body: some View {
		NavigationStack {
			ScrollView {
				VStack(alignment: .leading, spacing: 20) {
					HStack {
						Label(approval.action, systemImage: "shield.lefthalf.filled").font(.title2.bold())
						Spacer()
						Text(risk).font(.subheadline.bold())
							.foregroundStyle(approval.risk == "dangerous" ? Color.red : .brand)
					}
					VStack(spacing: 12) {
						LabeledContent("Computer", value: cloud.selected?.name ?? "")
						LabeledContent("Workspace", value: cloud.workspaceName)
						if let thread = cloud.thread { LabeledContent("Conversation", value: thread.label) }
						LabeledContent("Tool", value: approval.tool)
					}.font(.subheadline)
					if approval.desktopOnly {
						Label("This action is too long to show or may contain sensitive information. Review it on your computer to approve it. You can deny it here.", systemImage: "lock")
							.foregroundStyle(.secondary)
					} else {
						Text(verbatim: approval.detail)
							.font(.system(.subheadline, design: .monospaced)).textSelection(.enabled)
							.accessibilityIdentifier("approval.command")
							.lineSpacing(4).frame(maxWidth: .infinity, alignment: .leading)
							.padding(16).background(Color.surface, in: RoundedRectangle(cornerRadius: 16))
					}
				}.padding(20)
			}
			.safeAreaInset(edge: .bottom) {
				HStack(spacing: 12) {
					Button("Deny", role: .destructive) {
						cloud.decide(approval, allow: false)
						dismiss()
					}.buttonStyle(.bordered).controlSize(.large)
					if !approval.desktopOnly {
						Button {
							if cloud.sharingAllowed { confirming = true } else { showSharing = true }
						} label: { Text("Allow Once").frame(maxWidth: .infinity) }
							.buttonStyle(PrimaryButton()).accessibilityIdentifier("approval.once")
							.sheet(isPresented: $showSharing) { TaskSharing() }
							.confirmationDialog("Allow this action in “\(cloud.workspaceName)”?", isPresented: $confirming, titleVisibility: .visible) {
								Button("Confirm", role: approval.risk == "dangerous" ? .destructive : nil) {
									cloud.decide(approval, allow: true)
									dismiss()
								}
								Button("Cancel", role: .cancel) {}
							}
					}
				}
				.disabled(!cloud.connected || cloud.waiting || !cloud.approvals.contains(approval))
				.padding().background(.bar)
			}
			.navigationTitle("Review Action").navigationBarTitleDisplayMode(.inline)
			.toolbar { ToolbarItem(placement: .cancellationAction) { Button("Later") { dismiss() } } }
			.onChange(of: cloud.approvals) { if !cloud.approvals.contains(approval) { dismiss() } }
			.onChange(of: cloud.connected) { if !cloud.connected { dismiss() } }
		}
	}
}
