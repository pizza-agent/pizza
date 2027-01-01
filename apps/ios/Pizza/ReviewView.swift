import SwiftUI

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
					if cloud.isDemo {
						Label("This is a demo. No commands will run.", systemImage: "info.circle").font(.subheadline)
					}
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
					let changes = (cloud.chat?.activity ?? []).filter { $0.sessionId == cloud.chat?.sessionId }
						.prefix { $0.kind != "started" }.filter { $0.kind == "file" }
					if !changes.isEmpty {
						Text("Recent changes in this task").font(.headline)
						ForEach(changes) { change in
							HStack {
								Label(change.label, systemImage: "doc.text")
								Spacer()
								ChangeCount(event: change)
							}.font(.subheadline)
						}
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
