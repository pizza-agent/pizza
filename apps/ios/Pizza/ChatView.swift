import SwiftUI

struct ChatView: View {
	@Environment(DemoStore.self) private var store
	@Environment(DeviceConnection.self) private var connection
	let id: UUID
	@State private var review: SessionEvent?
	@State private var showBranches = false
	@State private var forkID: UUID?
	@State private var composing = false

	var body: some View {
		if let session = store.session(id) {
			MessageTimeline(revision: store.localEvents(session).last?.id, composing: $composing) {
				if session.id == store.main.id {
					PizzaPet(smiling: true).frame(width: 90, height: 90)
						.frame(maxWidth: .infinity)
				}
				ForEach(store.transcript(session)) { event in
					message(event, in: session)
				}
				if session.id == store.main.id && store.localEvents(session).count == 1 && (store.drafts[id] ?? "").isEmpty {
					Button {
						store.drafts[id] = String(localized: "Summarize my tasks")
						connection.send(id)
					} label: {
						Label("Summarize tasks", systemImage: "list.bullet")
							.font(.subheadline.bold())
							.padding(.horizontal, 17).frame(minHeight: 44)
							.background(.orange.opacity(0.10), in: Capsule())
					}
					.disabled(store.offline)
				}
			}
			.safeAreaInset(edge: .bottom, spacing: 0) { composer(session) }
			.navigationBarTitleDisplayMode(.inline)
			.toolbar(.visible, for: .navigationBar)
			.toolbar(.hidden, for: .tabBar)
			.toolbar {
				ToolbarItem(placement: .principal) {
					VStack(spacing: 1) {
						Text(session.title).font(.headline).lineLimit(1)
						ComputerButton(compact: true)
					}
				}
				if session.id != store.main.id {
					ToolbarItem(placement: .topBarTrailing) {
						Button("Branch", systemImage: "arrow.triangle.branch") {
							showBranches = true
						}
						.disabled(!connection.canSend)
					}
				}
			}
			.sheet(item: $review) { event in ReviewView(event: event) }
			.sheet(isPresented: $showBranches) {
				NavigationStack {
					List {
						Section("Choose the last message to keep") {
							ForEach(store.transcript(session)) { event in
								switch event.body {
								case .user, .assistant:
									Button {
										forkID = connection.fork(id, at: event.id)
										showBranches = false
									} label: {
										VStack(alignment: .leading, spacing: 6) {
											Text(event.author).font(.caption.bold()).foregroundStyle(Color.brand)
											Text(event.summary).lineLimit(3)
										}
									}
									.foregroundStyle(.primary)
								default: EmptyView()
								}
							}
						}
					}
					.navigationTitle("Branch Conversation")
					.navigationBarTitleDisplayMode(.inline)
					.toolbar {
						ToolbarItem(placement: .cancellationAction) {
							Button("Cancel") { showBranches = false }
						}
					}
				}
				.presentationDetents([.medium, .large])
			}
			.navigationDestination(item: $forkID) { ChatView(id: $0) }
		}
	}

	@ViewBuilder private func message(_ event: SessionEvent, in session: Session) -> some View {
		switch event.body {
		case .user(let text):
			Text(text)
				.lineSpacing(3)
				.textSelection(.enabled)
				.padding(.horizontal, 16).padding(.vertical, 12)
				.background(.orange.opacity(0.14), in: RoundedRectangle(cornerRadius: 20))
				.padding(.leading, 38)
				.frame(maxWidth: .infinity, alignment: .trailing)
		case .assistant, .report:
			VStack(alignment: .leading, spacing: 7) {
				HStack(spacing: 5) {
					PizzaPet().frame(width: 29, height: 29)
					Text("Pizza").font(.system(.headline, design: .rounded, weight: .bold))
					RelativeTime(date: event.time)
				}
				Text(event.summary).lineSpacing(5).textSelection(.enabled)
				if case .report(let tasks) = event.body {
					ForEach(tasks) { task in
						NavigationLink(value: Route.chat(task.id)) {
							HStack(spacing: 12) {
								WorkspaceIcon(workspace: task.session.workspace)
								VStack(alignment: .leading, spacing: 4) {
									Text(task.session.title).font(.headline).multilineTextAlignment(.leading)
									Text(task.needsApproval ? String(localized: "Needs approval") : String(localized: "In progress"))
										.font(.footnote)
										.foregroundStyle(task.needsApproval ? Color.brand : .success)
								}
								Spacer()
								Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(.secondary)
							}
							.padding(10)
							.background(Color.surface, in: RoundedRectangle(cornerRadius: 16))
						}
						.buttonStyle(.plain)
						.accessibilityIdentifier("report.\(task.session.title)")
					}
				}
			}
		case .command(let command, let result):
			DisclosureGroup {
				Text(command).font(.system(.footnote, design: .monospaced)).textSelection(.enabled)
					.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 6)
			} label: {
				Label(result, systemImage: "checkmark.circle").foregroundStyle(.secondary)
			}
			.font(.subheadline).tint(.secondary)
		case .changes(let files):
			DisclosureGroup {
				ForEach(files) { file in FileDiff(file: file, expanded: false) }
			} label: {
				HStack {
					Image(systemName: "doc.on.doc").foregroundStyle(.secondary)
					ChangeCount(files: files)
				}
			}
			.tint(.secondary)
		case .running(let text):
			if store.localEvents(session).last?.id == event.id {
				Label(text, systemImage: "waveform").font(.callout).foregroundStyle(Color.success)
			}
		case .approval(_, let command, _):
			if store.pending.contains(where: { $0.id == event.id }) && event.session == session.id {
				ApprovalCard(event: event) { review = event }
			} else {
				Text(command).font(.system(.subheadline, design: .monospaced))
					.foregroundStyle(.secondary)
			}
		case .decision(_, let allowed):
			Label(event.summary, systemImage: allowed ? "checkmark.circle.fill" : "xmark.circle")
				.font(.callout).foregroundStyle(allowed ? Color.success : .secondary)
		case .stopped, .fork:
			Text(event.summary).font(.footnote).foregroundStyle(.secondary)
				.frame(maxWidth: .infinity)
		}
	}

	private func composer(_ session: Session) -> some View {
		let draft = Binding(get: { store.drafts[id] ?? "" }, set: { store.drafts[id] = $0 })
		let isRunning = store.running.contains { $0.id == id }
		let pending = store.pending.contains { $0.session == id }

		return VStack(spacing: 0) {
			if store.offline { OfflineBanner() }
			MessageComposer(
				text: draft, focused: $composing, identifier: "composer",
				destination: store.computer.rawValue + " · " + session.title,
				connected: connection.canSend, running: isRunning, pendingApproval: pending,
				waiting: false, sending: false,
				send: { connection.send(id) }, stop: pending ? nil : { connection.stop(id) }
			)
		}
	}
}

private extension SessionEvent {
	var author: String {
		if case .user = body { return String(localized: "You") }
		return "Pizza"
	}
}
