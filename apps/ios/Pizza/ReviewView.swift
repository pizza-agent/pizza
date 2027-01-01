import SwiftUI

struct ApprovalCard: View {
	@Environment(DemoStore.self) private var store
	let event: SessionEvent
	var showSession = false
	let review: () -> Void

	var body: some View {
		if case .approval(let title, let command, _) = event.body {
			let files = store.changes(before: event)
			VStack(alignment: .leading, spacing: 14) {
				HStack(spacing: 11) {
					Image(systemName: "arrow.up.right.square.fill")
						.font(.title2).foregroundStyle(Color.brand)
						.frame(width: 40, height: 40)
						.background(.orange.opacity(0.15), in: RoundedRectangle(cornerRadius: 13))
					VStack(alignment: .leading, spacing: 3) {
						Text(title).font(.headline).foregroundStyle(Color.primary)
						if let session = store.session(event.session) {
							if showSession {
								NavigationLink(value: Route.chat(session.id)) {
									HStack(spacing: 3) {
										Text("\(session.workspace.rawValue) · \(session.title)").lineLimit(1)
										Image(systemName: "chevron.right").font(.caption2.bold())
									}
									.contentShape(Rectangle())
								}
								.accessibilityIdentifier("approval.session")
							} else {
								Text(session.workspace.rawValue)
							}
						}
					}
					.font(.subheadline).foregroundStyle(.secondary)
					Spacer(minLength: 0)
					RelativeTime(date: event.time)
				}
				CommandLine(command: command)
				ViewThatFits(in: .horizontal) {
					HStack {
						ChangeCount(files: files)
						Spacer()
						reviewButton
					}
					VStack(alignment: .leading) {
						ChangeCount(files: files)
						reviewButton
					}
				}
			}
			.padding(16)
			.background(.background, in: RoundedRectangle(cornerRadius: 22))
			.overlay(RoundedRectangle(cornerRadius: 22).stroke(.orange.opacity(0.46), lineWidth: 1))
			.shadow(color: .orange.opacity(0.08), radius: 9, y: 4)
		}
	}

	private var reviewButton: some View {
		Button("Review Request", action: review)
			.buttonStyle(PrimaryButton())
	}
}

private struct CommandLine: View {
	let command: String
	var body: some View {
		HStack(alignment: .firstTextBaseline, spacing: 8) {
			Image(systemName: "chevron.right").foregroundStyle(.secondary).font(.caption.bold())
			Text(command).font(.system(.subheadline, design: .monospaced)).textSelection(.enabled)
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.padding(12)
		.background(Color.surface, in: RoundedRectangle(cornerRadius: 12))
	}
}

struct ChangeCount: View {
	let files: [FileChange]

	var body: some View {
		HStack(spacing: 7) {
			Text("\(files.count) files").foregroundStyle(.secondary)
			Text("+\(files.map(\.added).reduce(0, +))").foregroundStyle(Color.success)
			Text("−\(files.map(\.removed).reduce(0, +))").foregroundStyle(.red)
		}
		.font(.subheadline.weight(.medium))
		.monospacedDigit()
	}
}

struct ReviewView: View {
	@Environment(DemoStore.self) private var store
	@Environment(DeviceConnection.self) private var connection
	@Environment(\.dismiss) private var dismiss
	let event: SessionEvent

	var body: some View {
		NavigationStack {
			if case .approval(let title, let command, let effect) = event.body {
				let files = store.changes(before: event)
				ScrollView {
					VStack(alignment: .leading, spacing: 18) {
						Label("\(store.computer.rawValue)  /  \(store.session(event.session)?.workspace.rawValue ?? "")",
							systemImage: store.computer.icon)
							.font(.subheadline).foregroundStyle(.secondary)
						Text(title).font(.title2.bold())
						CommandLine(command: command)
						Text(effect).font(.callout).lineSpacing(4)
						Divider()
						HStack {
							Text("File changes").font(.headline)
							Spacer()
							ChangeCount(files: files)
						}
						ForEach(files) { file in
							FileDiff(file: file, expanded: file.id == files.first?.id)
						}
					}
					.padding(20)
				}
				.safeAreaInset(edge: .bottom, spacing: 0) {
					VStack(spacing: 12) {
						if store.offline { OfflineBanner() }
						Text("This is a demo. No commands will run.")
							.font(.footnote).foregroundStyle(.secondary)
						HStack(spacing: 12) {
							Button("Deny") { decide(false) }
								.buttonStyle(DeclineButton())
							Button { decide(true) } label: {
								ViewThatFits(in: .horizontal) {
									Label("Approve Once", systemImage: "checkmark").fixedSize()
									Text("Approve Once")
								}
								.font(.headline)
								.frame(maxWidth: .infinity, minHeight: 50)
							}
							.buttonStyle(PrimaryButton())
						}
						.disabled(!connection.canSend || !store.pending.contains { $0.id == event.id })
					}
					.padding(.horizontal, 20).padding(.vertical, 12)
					.background(Color.canvas)
				}
				.navigationTitle("Confirm Action")
				.navigationBarTitleDisplayMode(.inline)
				.toolbar {
					ToolbarItem(placement: .cancellationAction) {
						Button("Close", systemImage: "xmark") { dismiss() }
					}
				}
			}
		}
		.presentationDragIndicator(.visible)
	}

	private func decide(_ allow: Bool) {
		connection.resolve(event.id, allow: allow)
		dismiss()
	}
}

private struct DeclineButton: ButtonStyle {
	@Environment(\.isEnabled) private var enabled

	func makeBody(configuration: Configuration) -> some View {
		configuration.label
			.font(.headline).foregroundStyle(.red)
			.frame(maxWidth: .infinity, minHeight: 50)
			.background(Color.surface, in: Capsule())
			.opacity(enabled ? (configuration.isPressed ? 0.65 : 1) : 0.4)
	}
}

struct FileDiff: View {
	let file: FileChange
	@State var expanded: Bool
	@State private var width: CGFloat = 0

	var body: some View {
		DisclosureGroup(isExpanded: $expanded) {
			ScrollView(.horizontal) {
				VStack(alignment: .leading, spacing: 0) {
					ForEach(file.lines.indices, id: \.self) { index in
						let line = file.lines[index]
						let tint: Color = line.hasPrefix("+") ? .success : line.hasPrefix("-") ? .red : .secondary
						HStack(spacing: 9) {
							Text("\(file.number(at: index))").foregroundStyle(.secondary)
							Text(line.prefix(1)).foregroundStyle(tint)
							Text(line.dropFirst())
						}
						.padding(.horizontal, 12).padding(.vertical, 4)
						.frame(minWidth: width, maxWidth: .infinity, alignment: .leading)
						.background(tint.opacity(line.hasPrefix(" ") ? 0 : 0.10), in: Rectangle())
					}
				}
				.font(.system(.footnote, design: .monospaced))
				.textSelection(.enabled)
			}
			.onGeometryChange(for: CGFloat.self, of: { $0.size.width }) { width = $0 }
			.padding(.horizontal, -12).padding(.top, 6)
		} label: {
			Label(file.path, systemImage: "doc.text")
				.font(.system(.subheadline, design: .monospaced, weight: .medium))
				.foregroundStyle(Color.primary)
		}
		.tint(.secondary)
		.padding(12)
		.background(Color.surface, in: RoundedRectangle(cornerRadius: 14))
	}
}
