import SwiftUI

struct CloudView: View {
	@Environment(CloudClient.self) private var cloud
	@EnvironmentObject private var notifications: ApprovalNotifications
	@State private var showNotifications = false
	@State private var showAccount = false
	@State private var switching = false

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
									Text("有操作等待审批").font(.headline)
									Text(host.name + " · 点按查看").font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
								}
								Spacer()
							}.contentShape(Rectangle())
						}.accessibilityIdentifier("cloud.alert")
						Button { cloud.dismissBanner() } label: {
							Image(systemName: "xmark").frame(width: 44, height: 44)
						}.accessibilityLabel("关闭提醒")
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
		if let device = cloud.selected {
			CloudConversation(device: device) { switching = true }
				.id(device.id)
				.sheet(isPresented: $switching) {
					directory.presentationDragIndicator(.visible)
				}
		} else {
			directory
		}
	}

	private var directory: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: 24) {
				HStack(spacing: 12) {
					PizzaPet().frame(width: 48, height: 48).background(.background, in: Circle())
					VStack(alignment: .leading, spacing: 3) {
						Text(cloud.user?.displayName ?? "Pizza").font(.headline)
						Text("Pizza 账号").font(.footnote).foregroundStyle(.secondary)
					}
					Spacer()
					Button { showNotifications = true } label: {
						Image(systemName: notifications.enabled ? "bell.fill" : "bell")
							.frame(width: 44, height: 44).background(.background, in: Circle())
					}
					.buttonStyle(.plain)
					.accessibilityLabel("审批通知")
					.accessibilityIdentifier("cloud.notifications")
					.sheet(isPresented: $showNotifications) { NotificationSettings() }
					Button { showAccount = true } label: {
						Image(systemName: "person.crop.circle")
							.frame(width: 44, height: 44).background(.background, in: Circle())
					}
					.buttonStyle(.plain)
					.accessibilityLabel("账号与隐私")
					.accessibilityIdentifier("cloud.account")
					.sheet(isPresented: $showAccount) { CloudAccountView() }
				}
				VStack(alignment: .leading, spacing: 7) {
					Text(cloud.selected == nil ? "我的电脑" : "切换电脑").font(.largeTitle.bold())
					Label(cloud.online ? "\(cloud.computers.count) 台在线 · 云端已连接" : "等待云端转发服务",
						  systemImage: cloud.online ? "checkmark.icloud" : "icloud.slash")
						.font(.subheadline).foregroundStyle(.secondary)
				}
				if !cloud.online || cloud.computers.isEmpty {
					VStack(spacing: 12) {
						PizzaDesk()
						Text(cloud.online ? "暂无在线电脑" : "正在连接 Pizza 云端").font(.headline)
						if !cloud.online {
							Text("请检查网络连接，或下拉刷新。")
								.font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
							Button("重新连接") { Task { await cloud.refresh() } }.buttonStyle(PrimaryButton())
						}
					}
					.frame(maxWidth: .infinity)
				} else {
					VStack(spacing: 12) {
						ForEach(cloud.computers) { device in
							let current = device.id == cloud.selected?.id
							Button {
								switching = false
								if !current { cloud.select(device) }
							} label: {
								HStack(spacing: 14) {
									Image(systemName: device.system == "macOS" ? "laptopcomputer" : "desktopcomputer")
										.font(.title2).frame(width: 52, height: 52)
										.background(Color.surface, in: RoundedRectangle(cornerRadius: 16))
										.overlay(alignment: .bottomTrailing) {
											Circle().fill(Color.green).frame(width: 12, height: 12)
												.overlay(Circle().stroke(Color.canvas, lineWidth: 2))
										}
									VStack(alignment: .leading, spacing: 5) {
										Text(device.name).font(.headline).lineLimit(2)
										Text(device.system + (current ? " · 当前电脑" : " · 在线"))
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
				if cloud.selected == nil, let days = cloud.profile?.week, !days.isEmpty {
					CloudUsageView(days: days)
				}
				if cloud.computers.isEmpty {
					Text("在电脑上用同一账号登录 Pizza，前往「账号与用量」，打开「允许手机访问」。")
						.font(.footnote).foregroundStyle(.secondary).lineSpacing(4)
				} else {
					DisclosureGroup {
						Text("在另一台电脑用同一账号登录 Pizza，前往「账号与用量」，打开「允许手机访问」。任务在所选电脑上运行。")
							.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 6)
							.font(.footnote).foregroundStyle(.secondary).lineSpacing(4)
					} label: {
						Label("连接其他电脑", systemImage: "plus.circle").font(.subheadline.weight(.medium))
					}.padding(.horizontal, 4)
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
	@State private var showWorkspace = false
	@State private var sessions = false
	@State private var composing = false

	var body: some View {
		@Bindable var cloud = cloud
		VStack(spacing: 0) {
			HStack {
				Button { cloud.select(nil) } label: {
					Image(systemName: "chevron.left").frame(width: 44, height: 44)
				}.accessibilityLabel("返回我的电脑")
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
				if cloud.supportsWorkspaces && cloud.chat != nil {
					PizzaPet(smiling: cloud.chat?.running == true).frame(width: 44, height: 44)
				} else {
					Button {
						sessions = false
						composing = false
						showWorkspace = true
					} label: {
						Image(systemName: "square.grid.2x2").font(.title3).frame(width: 44, height: 44)
							.background(Color.canvas.opacity(0.8), in: Circle())
					}.accessibilityLabel("工作区").accessibilityIdentifier("cloud.workspaces")
				}
			}.buttonStyle(.plain).padding(12).background(headerColor)
			if let chat = cloud.chat {
				if cloud.supportsWorkspaces {
					HStack(spacing: 8) {
						Button {
							sessions = false
							composing = false
							showWorkspace = true
						} label: {
							Label(cloud.otherPending > 0 ? "工作区 · \(cloud.otherPending)" : "工作区", systemImage: cloud.otherPending > 0 ? "shield.lefthalf.filled" : "folder").font(.subheadline.weight(.medium))
						}
						.accessibilityIdentifier("cloud.workspaces")
						Divider().frame(height: 16)
						Button {
							sessions = true
							composing = false
							showWorkspace = true
						} label: {
							HStack {
								Text(cloud.thread?.label ?? "当前会话").lineLimit(1).foregroundStyle(Color.primary)
								Spacer()
								if let pending = chat.sessions?.filter({ $0.id != chat.sessionId }).reduce(0, { $0 + $1.pending }), pending > 0 {
									Text("\(pending) 待审批").foregroundStyle(Color.brand)
								}
								Image(systemName: "chevron.up.chevron.down")
							}.font(.subheadline).foregroundStyle(Color.secondary).frame(minHeight: 44).contentShape(Rectangle())
						}.accessibilityIdentifier("cloud.sessions")
					}.padding(.horizontal, 18)
					Divider()
				}
				MessageTimeline(revision: chat.messages.last?.text, composing: $composing) {
					if chat.messages.isEmpty {
						PizzaDesk().frame(maxWidth: .infinity)
						Text("把任务交给这台电脑上的 Pizza。").frame(maxWidth: .infinity).foregroundStyle(.secondary)
					}
					ForEach(Array(chat.messages.enumerated()), id: \.offset) { _, message in
						let mine = message.role == "user"
						HStack(alignment: .top, spacing: 9) {
							if mine { Spacer(minLength: 36) }
							else { PizzaPet().frame(width: 32, height: 32) }
							Text(verbatim: message.text)
								.textSelection(.enabled).lineSpacing(4).padding(14)
								.background(mine ? headerColor : Color.surface, in: RoundedRectangle(cornerRadius: 18))
						}
					}
				}
				.id(chat.sessionId)
				if cloud.connected && !cloud.approvals.isEmpty {
					ScrollView(.vertical) {
						VStack {
							ForEach(cloud.approvals) { item in
								Button {
									composing = false
									cloud.review = item
								} label: {
									HStack(spacing: 12) {
										Image(systemName: "shield.lefthalf.filled").font(.title2).foregroundStyle(Color.brand)
										VStack(alignment: .leading, spacing: 4) {
											Text("等待审批 · \(item.action)").font(.subheadline.bold())
											Text(verbatim: item.desktopOnly ? "需要在电脑上核对" : item.detail)
												.font(.caption.monospaced()).lineLimit(1).foregroundStyle(.secondary)
										}
										Spacer()
										Text("查看").font(.subheadline.weight(.semibold)).foregroundStyle(Color.brand)
									}
									.padding(14).background(Color.brand.opacity(0.1), in: RoundedRectangle(cornerRadius: 18))
								}.buttonStyle(.plain).padding(.horizontal, 14).accessibilityIdentifier("cloud.approval." + item.id)
							}
						}
					}
					.scrollBounceBehavior(.basedOnSize)
					.frame(height: cloud.approvals.count == 1 ? 78 : 135)
				}
			} else if cloud.unavailable {
				Spacer()
				ContentUnavailableView("暂时无法打开工作区", systemImage: "folder.badge.questionmark",
					description: Text("请确认电脑上的项目仍可用，或切换到其他工作区。"))
				Button("重试") { cloud.select(device, workspace: cloud.workspace) }
				Spacer()
			} else if cloud.connected {
				Spacer()
				ProgressView("正在读取本机对话…")
				Spacer()
			} else { Spacer() }
			if !cloud.connected {
				Button("电脑已断开，切换电脑", action: switchDevice).font(.subheadline).padding()
			}
			if let notice = cloud.notice {
				Text(notice).font(.footnote).foregroundStyle(.secondary).padding(.horizontal)
			}
			if let key = cloud.draftKey, let chat = cloud.chat {
				MessageComposer(
					text: Binding(get: { cloud.draft(for: key) }, set: { cloud.editDraft($0, for: key) }),
					focused: $composing, identifier: "cloud.composer",
					destination: device.name + " · " + cloud.workspaceName,
					connected: cloud.connected, running: chat.running, pendingApproval: !cloud.approvals.isEmpty,
					waiting: cloud.waiting, sending: cloud.sendingPrompt,
					send: { cloud.submitDraft(key) },
					stop: chat.turnId.map { turn in { cloud.stopTask(turn, for: key) } }
				).id(key)
			}
		}
		.sheet(isPresented: $showWorkspace) {
			CloudWorkspaceView(showSessions: sessions).presentationDragIndicator(.visible)
		}
		.alert("切换到待审批会话？", isPresented: Binding(get: { cloud.requestedThread != nil }, set: { _ in })) {
			Button("取消", role: .cancel) { cloud.cancelTarget() }
			Button("切换并查看") { cloud.switchForReview() }
		} message: { Text("将在电脑上同步切换到「" + (cloud.requestedThread?.label ?? "") + "」。") }
		.sheet(item: $cloud.review) { item in
			// A half-height sheet on a short phone can put even a one-line
			// command entirely behind the decision bar.
			let needsRoom = typeSize > .large || item.detail.count > 100 || item.detail.contains(where: \.isNewline)
			CloudReview(approval: item)
				.presentationDetents(needsRoom ? [.large] : [.height(460), .large])
				.presentationDragIndicator(.visible)
		}
	}
}
