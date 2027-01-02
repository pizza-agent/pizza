import SwiftUI

struct CloudView: View {
	@Environment(CloudClient.self) private var cloud

	var body: some View {
		content
			.task(id: cloud.user) { await cloud.refreshPhoto() }
			.overlay(alignment: .top) {
				if let route = cloud.alert,
					let host = cloud.computers.first(where: { $0.source == route.source }) {
					HStack(spacing: 12) {
						Button { cloud.openApproval(route) } label: {
							HStack(spacing: 12) {
								Image(systemName: "shield.lefthalf.filled").font(.title2).foregroundStyle(Color.brand)
								VStack(alignment: .leading, spacing: 3) {
									Text("Approval requested").font(.headline)
									Text("\(host.name) · Tap to review").font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
								}
								Spacer()
							}.contentShape(Rectangle())
						}.accessibilityIdentifier("cloud.alert")
						Button { cloud.dismissBanner() } label: {
							Image(systemName: "xmark").frame(width: 44, height: 44)
						}.accessibilityLabel("Dismiss notification")
					}.buttonStyle(.plain).padding(.leading, 18).padding(.vertical, 12).padding(.trailing, 6)
						.background(.regularMaterial, in: RoundedRectangle(cornerRadius: 22))
						.shadow(color: .black.opacity(0.12), radius: 10, y: 4)
						.padding(.horizontal, 14).padding(.top, 6)
						.transition(.move(edge: .top).combined(with: .opacity))
				}
			}
			.animation(.easeOut(duration: 0.2), value: cloud.alert)
	}

	@ViewBuilder private var content: some View {
		@Bindable var cloud = cloud
		if let device = cloud.selected {
			CloudConversation(device: device)
				.id(device.source ?? device.id)
				.sheet(isPresented: $cloud.presentingComputers) {
					ComputerDirectory().presentationDragIndicator(.visible)
				}
		} else { ComputerDirectory() }
	}
}

private struct ComputerDirectory: View {
	@Environment(CloudClient.self) private var cloud
	@EnvironmentObject private var notifications: ApprovalNotifications
	@State private var showNotifications = false

	var body: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: 24) {
				HStack(spacing: 12) {
					AccountButton()
					if !cloud.isDemo {
						Button { showNotifications = true } label: {
							Image(systemName: notifications.enabled ? "bell.fill" : "bell")
								.frame(width: 44, height: 44).background(.background, in: Circle())
						}
						.buttonStyle(.plain)
						.accessibilityLabel("Approval notifications")
						.accessibilityIdentifier("cloud.notifications")
						.sheet(isPresented: $showNotifications) { NotificationSettings() }
					}
				}
				VStack(alignment: .leading, spacing: 7) {
					Text(cloud.selected == nil ? String(localized: "My Computers") : String(localized: "Switch Computer")).font(.largeTitle.bold())
					if !cloud.isDemo {
						Label(cloud.online ? String(localized: "\(cloud.computers.count) online · Connected to Pizza Cloud") :
							String(localized: "Waiting for Pizza Cloud"), systemImage: cloud.online ? "checkmark.icloud" : "icloud.slash")
							.font(.subheadline).foregroundStyle(.secondary)
					}
				}
				if (!cloud.isDemo && !cloud.online) || cloud.computers.isEmpty {
					VStack(spacing: 12) {
						PizzaDesk()
						Text(cloud.online ? String(localized: "No computers online") : String(localized: "Connecting to Pizza Cloud")).font(.headline)
						if !cloud.online {
							Text("Check your connection or pull down to refresh.")
								.font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
							Button("Reconnect") { Task { await cloud.refresh() } }.buttonStyle(PrimaryButton())
						}
					}
					.frame(maxWidth: .infinity)
				} else {
					VStack(spacing: 0) {
						ForEach(cloud.computers) { device in
							let current = device.id == cloud.selected?.id
							Button {
								cloud.presentingComputers = false
								if !current {
									cloud.chooseComputer(device)
								}
							} label: {
								HStack(spacing: 14) {
									Image(systemName: device.system == "macOS" ? "laptopcomputer" : "desktopcomputer")
										.font(.title2).frame(width: 40, height: 40)
										.overlay(alignment: .bottomTrailing) {
											Circle().fill(cloud.offline(device) ? Color.gray : Color.success).frame(width: 9, height: 9)
												.overlay(Circle().stroke(Color.paper, lineWidth: 2))
												.padding(4)
										}
									VStack(alignment: .leading, spacing: 5) {
										Text(device.name).font(.headline).lineLimit(2)
										Text(cloud.offline(device) ? String(localized: "Offline") : current ? String(localized: "\(device.system) · Current") : String(localized: "\(device.system) · Online"))
											.font(.subheadline).foregroundStyle(.secondary)
									}
									Spacer()
									Image(systemName: current ? "checkmark.circle.fill" : "chevron.right")
										.font(current ? .body : .caption.bold())
										.foregroundStyle(current ? Color.brand : Color.secondary.opacity(0.55))
								}.frame(minHeight: 46)
							}
							.buttonStyle(BrowseRowStyle())
							.accessibilityIdentifier("cloud.\(device.name)")
							if cloud.computers.last?.id != device.id { Divider().padding(.leading, 70) }
						}
					}.background(Color.paper, in: RoundedRectangle(cornerRadius: 20))
				}
				if cloud.isDemo {
					if cloud.computers.isEmpty {
						Button("Simulate Mac Studio Sign-In") { cloud.addSampleComputer() }
							.buttonStyle(PrimaryButton()).accessibilityIdentifier("demo.add")
					}
					Text("This demo uses sample data on this iPhone. It never connects to your computer or runs commands.")
						.font(.footnote).foregroundStyle(.secondary)
				} else if cloud.computers.isEmpty {
					if cloud.online { FirstComputerGuide() }
				} else {
					DisclosureGroup {
						Text("On another computer, sign in to Pizza with the same account. Go to “Account & usage” and turn on “Allow phone access”. Tasks run on the computer you select.")
							.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 6)
							.font(.footnote).foregroundStyle(.secondary).lineSpacing(4)
					} label: {
						Label("Connect another computer", systemImage: "plus.circle").font(.subheadline.weight(.medium))
					}.padding(.horizontal, 4)
				}
				if cloud.selected != nil {
					Button("Back to My Computers") {
						cloud.presentingComputers = false
						cloud.chooseComputer(nil)
					}.font(.subheadline.weight(.medium)).frame(minHeight: 44)
				}
				if let notice = cloud.notice { Text(notice).font(.footnote).foregroundStyle(.secondary) }
			}
			.padding(.horizontal, 20).padding(.vertical, 26)
		}
		.refreshable { await cloud.refresh() }
		.background(Color.desk)
	}
}

private struct CloudConversation: View {
	@Environment(CloudClient.self) private var cloud
	@Environment(\.dynamicTypeSize) private var typeSize
	@Environment(\.accessibilityReduceMotion) private var reduceMotion
	let device: CloudComputer
	@State private var composing = false
	@State private var sidebar = false
	@State private var history = false
	@State private var activity = false

	private var main: Bool { cloud.workspace == nil }
	private var needsAttention: Bool {
		cloud.workspaces.contains { ($0.pending ?? 0) > 0 }
			|| cloud.live?.contains { $0.pending > 0 && $0.workspaceId != nil } == true
	}
	private var historyNeedsAttention: Bool {
		guard let chat = cloud.chat else { return false }
		// Only flag conversations that can be reached from this history.
		// Workspace totals may still include a decision that just completed.
		return chat.sessions?.contains { $0.id != chat.sessionId && $0.pending > 0 } == true
	}

	private var attentionDot: some View {
		Circle().fill(Color.brand).frame(width: 7, height: 7)
			.overlay(Circle().stroke(Color.chatCanvas, lineWidth: 1.5)).offset(x: 3, y: -3)
			.accessibilityHidden(true)
	}

	private func toggleSidebar(_ visible: Bool) {
		composing = false
		withAnimation(reduceMotion ? nil : .easeOut(duration: 0.22)) { sidebar = visible }
	}

	private func backOrOpen() {
		if main { toggleSidebar(true) }
		else if cloud.connected && !cloud.waiting {
			composing = false
			cloud.visit(nil)
		}
	}

	var body: some View {
		ZStack(alignment: .leading) {
			conversation
				.background(Color.chatCanvas.ignoresSafeArea())
				.accessibilityHidden(sidebar)
				.simultaneousGesture(DragGesture(minimumDistance: 16).onEnded { drag in
					if drag.startLocation.x < 20 && drag.translation.width > 45 && abs(drag.translation.height) < drag.translation.width {
						backOrOpen()
					}
				})
			if sidebar {
				Color.black.opacity(0.38).ignoresSafeArea().onTapGesture { toggleSidebar(false) }
					.transition(.opacity)
				GeometryReader { bounds in
					WorkspaceSidebar(close: { toggleSidebar(false) }, openActivity: {
						toggleSidebar(false)
						activity = true
					})
					.frame(width: min(390, bounds.size.width * 0.86), height: bounds.size.height)
				}
				.transition(.move(edge: .leading))
				.simultaneousGesture(DragGesture(minimumDistance: 18).onEnded { value in
					if value.translation.width < -45 && abs(value.translation.height) < -value.translation.width {
						toggleSidebar(false)
					}
				})
			}
		}
		.onChange(of: cloud.workspace?.id) { sidebar = false; composing = false }
		.sheet(isPresented: $activity) { NavigationStack { ActivityView() }.presentationDragIndicator(.visible) }
		.sheet(isPresented: $history) { ConversationHistory().presentationDragIndicator(.visible) }
	}

	private var header: some View {
		HStack(spacing: 6) {
			Button(action: backOrOpen) {
				Group {
					if main {
						Image(systemName: "sidebar.left").font(.title3)
							.overlay(alignment: .topTrailing) { if needsAttention { attentionDot } }
					} else {
						HStack(spacing: 0) {
							Image(systemName: "chevron.left").font(.subheadline.bold())
							PizzaPet().frame(width: 30, height: 30)
						}
					}
				}.frame(width: 44, height: 44).contentShape(Rectangle())
			}
			.accessibilityLabel(main ? "Open sidebar" : "Back to Pizza")
			.accessibilityValue(main && needsAttention ? String(localized: "Needs approval") : "")
			.accessibilityIdentifier(main ? "cloud.workspaces" : "chat.back")
			.disabled(!main && (cloud.waiting || !cloud.connected))
			Spacer(minLength: 0)
			Button(action: switchDevice) {
				VStack(spacing: 0) {
					if main {
						HStack(spacing: 2) {
							PizzaPet(smiling: cloud.chat?.running == true).frame(width: 28, height: 28)
							Text("Pizza").font(.system(.headline, design: .monospaced))
							if cloud.isDemo { Text("Demo").font(.caption2).foregroundStyle(.secondary).padding(.leading, 3) }
						}
					} else {
						Text(verbatim: cloud.thread?.label ?? cloud.workspaceName).font(.headline).lineLimit(1)
					}
					HStack(spacing: 5) {
						Circle().fill(cloud.connected ? Color.success : .gray).frame(width: 7, height: 7)
						if let project = cloud.workspace {
							Text(verbatim: project.name).truncationMode(.middle)
							Text(verbatim: "·")
						}
						Text(verbatim: device.name).truncationMode(.middle).layoutPriority(1)
						Image(systemName: "chevron.down").font(.caption2.bold())
					}.lineLimit(1).font(.caption).foregroundStyle(.secondary)
				}.frame(minHeight: 48).contentShape(Rectangle())
			}.accessibilityIdentifier("cloud.switch")
			.disabled(cloud.waiting)
			Spacer(minLength: 0)
			Button { composing = false; history = true } label: {
				Image(systemName: "clock.arrow.circlepath").font(.title3)
					.overlay(alignment: .topTrailing) { if historyNeedsAttention { attentionDot } }
					.frame(width: 44, height: 44).contentShape(Rectangle())
			}
			.accessibilityLabel("Conversation history")
			.accessibilityValue(historyNeedsAttention ? String(localized: "Needs approval") : "")
			.accessibilityIdentifier("cloud.sessions")
			.disabled(!cloud.supportsWorkspaces || cloud.waiting || cloud.chat == nil || !cloud.connected || cloud.pendingVisit != nil || cloud.requestedThread != nil)
		}
		.buttonStyle(.plain).padding(.horizontal, 10).padding(.vertical, 5)
	}

	private func switchDevice() {
		composing = false
		cloud.presentingComputers = true
	}

	private func taskControls(_ chat: CloudChat) -> some View {
		HStack(spacing: 12) {
			if let item = cloud.approvals.first {
				Button {
					composing = false
					cloud.review = item
				} label: {
					HStack(spacing: 10) {
						Image(systemName: "hand.raised").foregroundStyle(Color.brand)
						VStack(alignment: .leading, spacing: 3) {
							Text(item.action).fontWeight(.medium)
							Text(verbatim: item.desktopOnly ? String(localized: "Review on your computer") : item.detail)
								.font(.caption.monospaced()).lineLimit(1).foregroundStyle(.secondary)
						}
						Spacer(minLength: 0)
						Text("Review").fontWeight(.semibold).foregroundStyle(Color.brand)
					}
					.padding(12).background(Color.brand.opacity(0.08), in: RoundedRectangle(cornerRadius: 16))
				}
				.accessibilityHint("Awaiting approval")
				.accessibilityIdentifier("cloud.approval." + item.id)
			} else {
				ProgressView().controlSize(.small)
				Text("Working").foregroundStyle(.secondary)
				Spacer()
			}
			if chat.running, let turn = chat.turnId, let key = cloud.draftKey {
				Button { cloud.stopTask(turn, for: key) } label: {
					Label("Stop", systemImage: "stop.fill")
						.padding(.horizontal, 12).padding(.vertical, 7)
						.background(Color.primary.opacity(0.065), in: Capsule())
						.frame(minHeight: 44).contentShape(Rectangle())
				}
				.accessibilityLabel("Stop task")
			}
		}
		.font(.subheadline).buttonStyle(.plain)
		.disabled(cloud.waiting).padding(.horizontal, 16)
	}

	private var conversation: some View {
		@Bindable var cloud = cloud
		return VStack(spacing: 0) {
			header.id(cloud.workspace?.id)
			Divider()
			if let target = cloud.pendingVisit ?? cloud.requestedThread {
				let reviewing = cloud.requestedThread != nil
				Spacer()
				VStack(spacing: 16) {
					Image(systemName: "bubble.left.and.bubble.right").font(.largeTitle).foregroundStyle(.secondary)
					Text(reviewing ? String(localized: "Switch to the conversation awaiting approval?") :
						String(localized: "Switch conversations?")).font(.title2.bold())
					Text("This will also switch to “\(target.label)” on your computer.").foregroundStyle(.secondary)
					Button {
						if reviewing { cloud.switchForReview() } else { cloud.confirmVisit() }
					} label: {
						Text(reviewing ? String(localized: "Switch and Review") : String(localized: "Switch Conversation"))
							.frame(maxWidth: .infinity)
					}
					.buttonStyle(PrimaryButton()).disabled(!cloud.connected || cloud.waiting)
					Button("Cancel") { cloud.cancelVisit(); cloud.cancelTarget() }
				}
				.multilineTextAlignment(.center).padding(32)
				Spacer()
			} else if cloud.changingSession {
				Spacer()
				ProgressView("Loading conversation…")
				Spacer()
			} else if let chat = cloud.chat {
				Transcript(chat: chat, composing: $composing)
				if cloud.connected, chat.running || !cloud.approvals.isEmpty {
					taskControls(chat)
				}
			} else if cloud.unavailable {
				Spacer()
				ContentUnavailableView("Can’t open this workspace", systemImage: "folder.badge.questionmark",
					description: Text("Check that the project is still available on your computer or switch workspaces."))
				Button("Try Again") { cloud.select(device, workspace: cloud.workspace) }
				Spacer()
			} else if cloud.connected {
				Spacer()
				ProgressView("Loading conversation…")
				Spacer()
			} else { Spacer() }
			if !cloud.connected {
				Button("Disconnected. Switch computers", action: switchDevice).font(.subheadline).padding()
			}
			if let notice = cloud.notice {
				Text(notice).font(.footnote).foregroundStyle(.secondary).padding(.horizontal)
			}
			if !cloud.changingSession, cloud.pendingVisit == nil, cloud.requestedThread == nil,
			   let key = cloud.draftKey, let chat = cloud.chat {
				MessageComposer(
					text: Binding(get: { cloud.draft(for: key) }, set: { cloud.editDraft($0, for: key) }),
					focused: $composing, identifier: "cloud.composer",
					destination: device.name + " · " + cloud.workspaceName, workspace: cloud.workspace?.name,
					connected: cloud.connected, running: chat.running, pendingApproval: !cloud.approvals.isEmpty,
					waiting: cloud.waiting, sending: cloud.sendingPrompt,
					send: { cloud.submitDraft(key) },
					needsSharingPermission: !cloud.sharingAllowed
				).id(key)
			}
		}
		.sheet(item: $cloud.review) { item in
			// A half-height sheet on a short phone can put even a one-line
			// command entirely behind the decision bar.
			let needsRoom = cloud.isDemo || cloud.chat?.activity?.contains(where: { $0.kind == "file" }) == true || typeSize > .large || item.detail.count > 100 || item.detail.contains(where: \.isNewline)
			CloudReview(approval: item)
				.presentationDetents(needsRoom ? [.large] : [.height(460), .large])
				.presentationDragIndicator(.visible)
		}
	}
}

private struct FirstComputerGuide: View {
	var body: some View {
		VStack(alignment: .leading, spacing: 18) {
			step("1.circle.fill", "Open Pizza Desktop", "Install the latest version and sign in with the same Pizza account.")
			step("2.circle.fill", "Allow phone access", "In Account & usage, turn on “Allow phone access”.")
			step("3.circle.fill", "Keep Pizza running", "Leave your computer awake and connected. It will appear here automatically.")
			Divider()
			Link(destination: PizzaLinks.support) {
				Label("Setup and troubleshooting", systemImage: "questionmark.circle").font(.subheadline.weight(.semibold))
			}
		}
		.padding(20).frame(maxWidth: .infinity, alignment: .leading)
		.background(.background, in: RoundedRectangle(cornerRadius: 22))
		.accessibilityIdentifier("cloud.setup")
	}

	private func step(_ number: String, _ title: LocalizedStringKey, _ detail: LocalizedStringKey) -> some View {
		HStack(alignment: .top, spacing: 12) {
			Image(systemName: number).font(.title2).foregroundStyle(Color.brand)
			VStack(alignment: .leading, spacing: 4) {
				Text(title).font(.headline)
				Text(detail).font(.subheadline).foregroundStyle(.secondary).lineSpacing(3)
			}
		}
	}
}
