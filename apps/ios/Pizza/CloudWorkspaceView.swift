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
						Picker("浏览", selection: $showSessions) {
							Text("工作区").tag(false)
							Text("会话").tag(true)
						}
						.pickerStyle(.segmented).padding(.horizontal, 20).padding(.bottom, 8)
						if showSessions { sessions } else { projects }
					}
				} else if cloud.chat == nil && cloud.connected && !cloud.unavailable {
					ProgressView("正在读取工作区…")
				} else {
					ContentUnavailableView {
						Label("工作区暂不可用", systemImage: "desktopcomputer")
					} description: {
						Text(cloud.connected ? "请更新电脑上的 Pizza，再重新连接。" : "请检查电脑的连接状态。")
					}
				}
			}
			.background(Color.surface)
			.navigationTitle(cloud.selected?.name ?? "Pizza")
			.navigationBarTitleDisplayMode(.inline)
			.toolbar {
				ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } }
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
					Text("在电脑上打开本地项目后，就可以在这里访问。")
						.font(.subheadline).foregroundStyle(.secondary)
				} else {
					let matches = cloud.workspaces.filter { query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) }
					if matches.isEmpty { Text("没有匹配的工作区").foregroundStyle(.secondary) }
					ForEach(matches) { project in projectRow(project) }
				}
			} header: {
				Text("本地工作区 · \(cloud.workspaces.count)")
			} footer: {
				Text("切换工作区不会停止其他任务。")
			}
		}
		.searchable(text: $query, prompt: "搜索工作区")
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
					Text(project?.name ?? "常驻助理").font(.body.weight(.medium)).lineLimit(2)
					if repeated, let project { Text(String(project.id.suffix(6))).font(.caption.monospaced()).foregroundStyle(.secondary) }
				}
				Spacer()
				let count = project == nil ? cloud.mainPending : (project?.pending ?? 0)
				if count > 0 {
					Text("\(count) 待审批").font(.caption.bold()).foregroundStyle(Color.brand)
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
					Label("新建会话", systemImage: "square.and.pencil").fontWeight(.medium)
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
								Text("\(thread.pending) 待审批").foregroundStyle(Color.brand).font(.caption.bold())
							} else if thread.running {
								Image(systemName: "waveform").foregroundStyle(Color.success).accessibilityLabel("处理中")
							}
						}.padding(.vertical, 7).contentShape(Rectangle())
					}
					.buttonStyle(.plain).accessibilityIdentifier("thread." + thread.id)
				}
			} header: {
				Text(cloud.workspaceName)
			} footer: {
				Text("显示最近 30 个会话，优先列出运行中的任务。选择或新建会话会同步切换电脑上的当前会话。")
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

	private var risk: String {
		switch approval.risk {
		case "safe": "低风险"
		case "moderate": "中等风险"
		default: "高风险"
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
						LabeledContent("电脑", value: cloud.selected?.name ?? "")
						LabeledContent("工作区", value: cloud.workspaceName)
						if let thread = cloud.thread { LabeledContent("会话", value: thread.label) }
						LabeledContent("工具", value: approval.tool)
					}.font(.subheadline)
					if approval.desktopOnly {
						Label("操作内容过长或可能包含敏感信息。请在电脑上核对后允许，也可以在这里拒绝。", systemImage: "lock")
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
					Button("拒绝", role: .destructive) {
						cloud.decide(approval, allow: false)
						dismiss()
					}.buttonStyle(.bordered).controlSize(.large)
					if !approval.desktopOnly {
						Button { confirming = true } label: { Text("仅允许本次").frame(maxWidth: .infinity) }
							.buttonStyle(PrimaryButton()).accessibilityIdentifier("approval.once")
							.confirmationDialog("允许在「\(cloud.workspaceName)」执行本次操作？", isPresented: $confirming, titleVisibility: .visible) {
								Button("确认允许", role: approval.risk == "dangerous" ? .destructive : nil) {
									cloud.decide(approval, allow: true)
									dismiss()
								}
								Button("取消", role: .cancel) {}
							}
					}
				}
				.disabled(!cloud.connected || cloud.waiting || !cloud.approvals.contains(approval))
				.padding().background(.bar)
			}
			.navigationTitle("操作审批").navigationBarTitleDisplayMode(.inline)
			.toolbar { ToolbarItem(placement: .cancellationAction) { Button("稍后") { dismiss() } } }
			.onChange(of: cloud.approvals) { if !cloud.approvals.contains(approval) { dismiss() } }
			.onChange(of: cloud.connected) { if !cloud.connected { dismiss() } }
		}
	}
}
