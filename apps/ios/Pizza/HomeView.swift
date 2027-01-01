import SwiftUI

let headerColor = Color(uiColor: UIColor { traits in
	traits.userInterfaceStyle == .dark
		? UIColor(red: 0.14, green: 0.12, blue: 0.10, alpha: 1)
		: UIColor(red: 1, green: 0.971, blue: 0.913, alpha: 1)
})

struct HomeView: View {
	@Environment(CloudClient.self) private var cloud
	@Environment(\.dynamicTypeSize) private var type
	@State private var expanded = false

	private var greeting: String {
		switch Calendar.current.component(.hour, from: Date()) {
		case 5..<11: String(localized: "Good morning")
		case 11..<14: String(localized: "Hello")
		case 14..<18: String(localized: "Good afternoon")
		default: String(localized: "Good evening")
		}
	}

	var body: some View {
		let tasks = cloud.tasks
		let active = tasks.filter { $0.running || $0.pending > 0 }
		let recent = tasks.filter { !$0.running && $0.pending == 0 }
		ScrollView {
			VStack(alignment: .leading, spacing: 0) {
				HStack(spacing: 0) {
					VStack(alignment: .leading, spacing: 7) {
						Text("\(greeting), \(cloud.user?.displayName ?? "Pizza")")
							.font(.system(.title, design: .rounded, weight: .bold)).tracking(-0.6)
							.lineLimit(2).minimumScaleFactor(0.8)
						if !cloud.connected {
							Text("Last synced conversations").foregroundStyle(.secondary)
						} else if active.isEmpty {
							Text("What’s on your mind?").foregroundStyle(.secondary)
						} else {
							Text("\(active.count) active").foregroundStyle(.secondary)
						}
					}
					.font(.subheadline)
					.frame(maxWidth: .infinity, alignment: .leading)
					if !type.isAccessibilitySize {
						PizzaDesk().scaleEffect(0.77).frame(width: 143, height: 118).offset(x: 9)
					}
				}
				.padding(.bottom, 10).padding(.top, type.isAccessibilitySize ? 24 : 4)
				Button {
					cloud.visit(nil)
				} label: {
					HStack(spacing: 12) {
						Image(systemName: "square.and.pencil").font(.title3).foregroundStyle(Color.brand)
						Text("Message Pizza…").foregroundStyle(.secondary)
						Spacer()
						Image(systemName: "arrow.up.right").font(.body.weight(.medium))
					}
					.padding(.horizontal, 18).frame(minHeight: 56)
					.background(Color.canvas, in: RoundedRectangle(cornerRadius: 18))
					.overlay(RoundedRectangle(cornerRadius: 18).stroke(.primary.opacity(0.09)))
					.shadow(color: .black.opacity(0.045), radius: 6, y: 2)
				}
				.buttonStyle(.plain).accessibilityLabel("Message Pizza").accessibilityIdentifier("home.message")
				.disabled(cloud.waiting || (!cloud.connected && cloud.workspace != nil))
				if !active.isEmpty { group("In progress", tasks: active) }
				if !recent.isEmpty {
					group("Recent conversations", tasks: expanded ? recent : Array(recent.prefix(6)))
					if recent.count > 6 {
						Button(expanded ? "Show Less" : "Show All") { expanded.toggle() }
							.font(.subheadline.weight(.medium)).frame(maxWidth: .infinity, minHeight: 48)
					}
				} else if active.isEmpty {
					if cloud.chat == nil && cloud.connected && !cloud.unavailable {
						ProgressView().frame(maxWidth: .infinity).padding(48)
					} else {
						Text("Your conversations on this computer will appear here.")
							.font(.subheadline).foregroundStyle(.secondary).padding(.top, 32)
					}
				}
			}
			.padding(.horizontal, 22).padding(.bottom, 30)
			.background(alignment: .top) {
				VStack(spacing: 0) {
					headerColor.frame(height: 138)
					Tablecloth().background(headerColor).mask(LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom))
				}.padding(.horizontal, -22)
			}
		}
		.refreshable { await cloud.refresh() }
	}

	private func group(_ label: LocalizedStringKey, tasks: [DeskItem]) -> some View {
		VStack(alignment: .leading, spacing: 0) {
			Text(label).font(.title3.bold()).padding(.bottom, 6)
			ForEach(tasks) { task in
				Button {
					cloud.visit(task.project, session: task.threadID, reviewPending: task.pending > 0,
								list: task.threadID == nil && task.pending == 0)
				} label: { TaskRow(item: task) }
				.buttonStyle(.plain)
				.accessibilityIdentifier("session." + task.title)
				.disabled(cloud.waiting || (!cloud.connected && cloud.workspace?.id != task.project?.id))
				if tasks.last?.id != task.id { Divider().padding(.leading, 42) }
			}
		}.padding(.top, 27)
	}
}

struct TaskRow: View {
	let item: DeskItem
	var body: some View {
		HStack(spacing: 12) {
			Group {
				if item.pending > 0 {
					Image(systemName: "hand.raised").foregroundStyle(Color.brand)
				} else if item.running {
					Image(systemName: "waveform").foregroundStyle(Color.success)
				} else {
					Image(systemName: item.project == nil ? "bubble.left" : "folder").foregroundStyle(.secondary)
				}
			}.font(.title3).frame(width: 30)
			VStack(alignment: .leading, spacing: 5) {
				Text(item.title).font(.body.weight(.medium)).lineLimit(2)
				HStack(spacing: 6) {
					if item.title != item.workspaceName { Text(item.workspaceName).lineLimit(1) }
					if item.pending > 0 {
						Text("Needs approval").foregroundStyle(Color.brand)
					} else if item.running {
						Text("In progress").foregroundStyle(Color.success)
					} else if let event = item.event {
						Text(event.date.formatted(.relative(presentation: .named, unitsStyle: .abbreviated))).lineLimit(1)
					} else if item.title == item.workspaceName { Text("Conversation") }
				}.font(.subheadline).foregroundStyle(.secondary)
			}
			Spacer(minLength: 4)
			Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(.tertiary)
		}
		.frame(minHeight: 48).padding(.vertical, 12).contentShape(Rectangle())
	}
}

struct Tablecloth: View {
	var body: some View {
		Canvas { c, size in
			for row in 0..<5 {
				for col in 0...Int(size.width / 20) where (row + col).isMultiple(of: 2) {
					c.fill(Path(CGRect(x: CGFloat(col * 20), y: CGFloat(row * 12), width: 20, height: 12)), with: .color(.orange.opacity(0.10)))
				}
			}
		}
		.frame(height: 60)
		.mask(LinearGradient(colors: [.clear, .black, .clear], startPoint: .top, endPoint: .bottom))
	}
}
