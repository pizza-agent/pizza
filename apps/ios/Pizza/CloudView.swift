import SwiftUI

struct CloudView: View {
	@Environment(CloudClient.self) private var cloud
	@EnvironmentObject private var notifications: ApprovalNotifications
	@State private var showNotifications = false
	@State private var showAccount = false
	@State private var tab = 0

	var body: some View {
		content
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
			NavigationStack(path: $cloud.path) {
				VStack(spacing: 0) {
					bar(device)
					if !cloud.connected {
						Button("Disconnected. Switch computers") { cloud.presentingComputers = true }
							.font(.subheadline).padding(10)
					}
					if let notice = cloud.notice {
						Text(notice).font(.footnote).foregroundStyle(.secondary).padding(.horizontal)
					}
					TabView(selection: $tab) {
						HomeView().tabItem { Label("Home", systemImage: "house") }.tag(0)
						CloudWorkspaceView(showSessions: false, embedded: true)
							.tabItem { Label("Workspaces", systemImage: "folder") }.tag(1)
						ActivityView().tabItem { Label("Activity", systemImage: "clock") }.tag(2)
					}
				}
				.toolbar(.hidden, for: .navigationBar)
				.navigationDestination(for: PhonePage.self) { page in
					switch page {
					case .threads:
						CloudWorkspaceView(showSessions: true, embedded: true)
							.navigationBarTitleDisplayMode(.inline)
					case .chat:
						CloudConversation(device: device) { cloud.presentingComputers = true }
							.toolbar(.hidden, for: .navigationBar)
					}
				}
			}
			.sheet(isPresented: $cloud.presentingComputers) { directory.presentationDragIndicator(.visible) }
			.onChange(of: cloud.path) {
				if cloud.path.last != .chat { cloud.cancelVisit(); cloud.cancelTarget(); cloud.review = nil }
			}
		} else { directory }
	}

	private func bar(_ device: CloudComputer) -> some View {
		HStack(spacing: 14) {
			Text("Pizza").font(.system(.title2, design: .rounded, weight: .bold)).tracking(-0.9)
			if cloud.isDemo { Text("Demo").font(.caption.weight(.medium)).foregroundStyle(.secondary) }
			Spacer(minLength: 0)
			Button { cloud.presentingComputers = true } label: {
				HStack(spacing: 6) {
					Circle().fill(cloud.connected ? Color.success : .secondary).frame(width: 7, height: 7)
					Text(device.name).font(.subheadline.weight(.medium)).lineLimit(1)
					Image(systemName: "chevron.down").font(.caption2.bold())
				}.frame(minHeight: 44).contentShape(Rectangle())
			}.buttonStyle(.plain).accessibilityIdentifier("cloud.switch")
			accountButton
		}.padding(.leading, 22).padding(.trailing, 10).padding(.top, 5)
		 .background(Color.canvas)
	}

	private var accountButton: some View {
		Button { showAccount = true } label: {
			Text(verbatim: String((cloud.user?.displayName ?? "Pizza").prefix(1)).uppercased())
				.font(.subheadline.weight(.semibold)).foregroundStyle(Color.brand)
				.dynamicTypeSize(...DynamicTypeSize.xxxLarge).lineLimit(1).minimumScaleFactor(0.7)
				.frame(width: 31, height: 31).background(Color.brand.opacity(0.11), in: Circle())
				.frame(width: 44, height: 44).contentShape(Rectangle())
		}
		.buttonStyle(.plain).accessibilityLabel("Account & Privacy")
		.accessibilityIdentifier("cloud.account")
		.sheet(isPresented: $showAccount) { CloudAccountView() }
	}

	private var directory: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: 24) {
				HStack(spacing: 12) {
					PizzaPet().frame(width: 48, height: 48).background(.background, in: Circle())
					VStack(alignment: .leading, spacing: 3) {
						Text(cloud.user?.displayName ?? "Pizza").font(.headline)
						Text(cloud.isDemo ? String(localized: "Demo") : String(localized: "Pizza account")).font(.footnote).foregroundStyle(.secondary)
					}
					Spacer()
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
					accountButton
				}
				if cloud.selected == nil { UsageLink() }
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
					VStack(spacing: 12) {
						ForEach(cloud.computers) { device in
							let current = device.id == cloud.selected?.id
							Button {
								cloud.presentingComputers = false
								if !current {
									tab = 0
									cloud.path = []
									cloud.select(device)
								}
							} label: {
								HStack(spacing: 14) {
									Image(systemName: device.system == "macOS" ? "laptopcomputer" : "desktopcomputer")
										.font(.title2).frame(width: 52, height: 52)
										.background(Color.surface, in: RoundedRectangle(cornerRadius: 16))
										.overlay(alignment: .bottomTrailing) {
											Circle().fill(cloud.offline(device) ? Color.gray : .green).frame(width: 12, height: 12)
												.overlay(Circle().stroke(Color.canvas, lineWidth: 2))
										}
									VStack(alignment: .leading, spacing: 5) {
										Text(device.name).font(.headline).lineLimit(2)
										Text(cloud.offline(device) ? String(localized: "Offline") : current ? String(localized: "\(device.system) · Current") : String(localized: "\(device.system) · Online"))
											.font(.subheadline).foregroundStyle(.secondary)
									}
									Spacer()
									Image(systemName: current ? "checkmark.circle.fill" : "chevron.right")
										.foregroundStyle(current ? Color.brand : .secondary)
								}
								.padding(16).background(.background, in: RoundedRectangle(cornerRadius: 22))
							}
							.buttonStyle(.plain)
							.accessibilityIdentifier("cloud.\(device.name)")
						}
					}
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
						cloud.path = []
						cloud.select(nil)
					}.font(.subheadline.weight(.medium)).frame(minHeight: 44)
				}
				if let notice = cloud.notice { Text(notice).font(.footnote).foregroundStyle(.secondary) }
			}
			.padding(.horizontal, 20).padding(.vertical, 26)
		}
		.refreshable { await cloud.refresh() }
		.background {
			LinearGradient(colors: [headerColor, .surface, .surface], startPoint: .top, endPoint: .bottom).ignoresSafeArea()
		}
	}
}

private struct CloudConversation: View {
	@Environment(CloudClient.self) private var cloud
	@Environment(\.dynamicTypeSize) private var typeSize
	let device: CloudComputer
	let switchDevice: () -> Void
	private enum Browser: Identifiable {
		case projects, sessions
		var id: Self { self }
	}
	@State private var browser: Browser?
	@State private var composing = false
	@State private var branching = false
	@Environment(\.dismiss) private var dismiss

	var body: some View {
		@Bindable var cloud = cloud
		VStack(spacing: 0) {
			HStack {
				Button { dismiss() } label: {
					Image(systemName: "chevron.left").frame(width: 44, height: 44)
				}.accessibilityLabel("Back").accessibilityIdentifier("chat.back")
				Spacer()
				Button {
					composing = false
					switchDevice()
				} label: {
					VStack(spacing: 4) {
						Text(cloud.workspaceName).font(.headline).lineLimit(1)
						HStack(spacing: 6) {
							Circle().fill(cloud.connected ? Color.green : .gray).frame(width: 8, height: 8)
							Text(device.name).lineLimit(1)
							Image(systemName: "chevron.down")
						}.font(.caption).foregroundStyle(.secondary)
					}
					.frame(minHeight: 48)
				}.accessibilityIdentifier("cloud.switch")
				Spacer()
				if let chat = cloud.chat, !chat.running, chat.messages.contains(where: { $0.role == "user" && $0.id != nil }) {
					Button { composing = false; branching = true } label: {
						Image(systemName: "arrow.triangle.branch").frame(width: 44, height: 44)
					}.accessibilityLabel("Branch").accessibilityIdentifier("chat.branch")
						.disabled(cloud.waiting || !cloud.connected || cloud.pendingVisit != nil || cloud.requestedThread != nil)
						.sheet(isPresented: $branching) { BranchPicker(chat: chat) }
				} else if cloud.supportsWorkspaces && cloud.chat != nil {
					PizzaPet(smiling: cloud.chat?.running == true).frame(width: 44, height: 44)
				} else {
					Button {
						composing = false
						browser = .projects
					} label: {
						Image(systemName: "square.grid.2x2").font(.title3).frame(width: 44, height: 44)
							.background(Color.canvas.opacity(0.8), in: Circle())
					}.accessibilityLabel("Workspaces").accessibilityIdentifier("cloud.workspaces")
				}
			}.buttonStyle(.plain).padding(.horizontal, 10).padding(.vertical, 4).background(headerColor)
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
					Button("Cancel") { cloud.cancelVisit(); cloud.cancelTarget(); dismiss() }
				}
				.multilineTextAlignment(.center).padding(32)
				Spacer()
			} else if cloud.changingSession {
				Spacer()
				ProgressView("Loading conversation…")
				Spacer()
			} else if let chat = cloud.chat {
				if cloud.supportsWorkspaces {
					HStack(spacing: 8) {
						Button {
							composing = false
							browser = .projects
						} label: {
							Label("Workspaces", systemImage: "folder").font(.subheadline.weight(.medium))
						}
						.accessibilityIdentifier("cloud.workspaces")
						Divider().frame(height: 16)
						Button {
							composing = false
							browser = .sessions
						} label: {
							HStack {
								Text(cloud.thread?.label ?? String(localized: "Current conversation")).lineLimit(1).foregroundStyle(Color.primary)
								Spacer()
								Image(systemName: "chevron.up.chevron.down")
							}.font(.subheadline).foregroundStyle(Color.secondary).frame(minHeight: 44).contentShape(Rectangle())
						}.accessibilityIdentifier("cloud.sessions")
					}.padding(.horizontal, 18)
					Divider()
				}
				Transcript(chat: chat, composing: $composing)
				if cloud.connected, let item = cloud.approvals.first {
					Button {
						composing = false
						cloud.review = item
					} label: {
						HStack(spacing: 12) {
							Image(systemName: "hand.raised").foregroundStyle(Color.brand)
							VStack(alignment: .leading, spacing: 4) {
								Text(item.action).font(.subheadline.weight(.medium))
								Text(verbatim: item.desktopOnly ? String(localized: "Review on your computer") : item.detail)
									.font(.caption.monospaced()).lineLimit(1).foregroundStyle(.secondary)
							}
							Spacer()
							Text("Review").font(.subheadline.weight(.semibold)).foregroundStyle(Color.brand)
						}
						.padding(14).background(Color.brand.opacity(0.08), in: RoundedRectangle(cornerRadius: 16))
					}
					.buttonStyle(.plain).padding(.horizontal, 14).accessibilityIdentifier("cloud.approval." + item.id)
					.disabled(cloud.waiting)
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
					destination: device.name + " · " + cloud.workspaceName,
					connected: cloud.connected, running: chat.running, pendingApproval: !cloud.approvals.isEmpty,
					waiting: cloud.waiting, sending: cloud.sendingPrompt,
					send: { cloud.submitDraft(key) },
					stop: chat.turnId.map { turn in { cloud.stopTask(turn, for: key) } },
					needsSharingPermission: !cloud.sharingAllowed
				).id(key)
			}
		}
		.sheet(item: $browser) { page in
			CloudWorkspaceView(showSessions: page == .sessions).presentationDragIndicator(.visible)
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
