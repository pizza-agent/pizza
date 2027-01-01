import SwiftUI

let headerColor = Color(uiColor: UIColor { traits in
	traits.userInterfaceStyle == .dark
		? UIColor(red: 0.14, green: 0.12, blue: 0.10, alpha: 1)
		: UIColor(red: 1, green: 0.971, blue: 0.913, alpha: 1)
})

struct HomeView: View {
	@Environment(CloudClient.self) private var cloud
	@State private var expanded = false

	var body: some View {
		let tasks = cloud.tasks
		let active = tasks.filter { $0.running || $0.pending > 0 }
		let recent = tasks.filter { !$0.running && $0.pending == 0 }
		ScrollView {
			VStack(alignment: .leading, spacing: 0) {
				if cloud.usage != nil {
					UsageLink().padding(.bottom, 19)
				}
				if !cloud.connected {
					Text("Last synced conversations").font(.subheadline).foregroundStyle(.secondary).padding(.bottom, 12)
				}
				Button {
					cloud.visit(nil)
				} label: {
					HStack(spacing: 10) {
						PizzaPet(smiling: true).frame(width: 34, height: 34)
						Text("Message Pizza…").foregroundStyle(.secondary)
						Spacer()
						Image(systemName: "arrow.up.right").font(.subheadline.weight(.semibold))
							.foregroundStyle(Color.canvas).frame(width: 30, height: 30)
							.background(.primary, in: Circle())
					}
					.padding(.horizontal, 14).frame(minHeight: 56)
					.background(Color.surface, in: RoundedRectangle(cornerRadius: 18))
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
			.padding(.horizontal, 22).padding(.top, 16).padding(.bottom, 30)
		}
		.refreshable { await cloud.refresh() }
		.task { await cloud.refreshUsageIfNeeded() }
	}

	private func group(_ label: LocalizedStringKey, tasks: [DeskItem]) -> some View {
		VStack(alignment: .leading, spacing: 0) {
			Text(label).font(.title3.bold()).padding(.bottom, 8)
			ForEach(tasks) { task in
				Button {
					cloud.visit(task.project, session: task.threadID, reviewPending: task.pending > 0,
								list: task.threadID == nil && task.pending == 0)
				} label: { TaskRow(item: task) }
				.buttonStyle(.plain)
				.accessibilityIdentifier("session." + task.title)
				.disabled(cloud.waiting || (!cloud.connected && cloud.workspace?.id != task.project?.id))
				if tasks.last?.id != task.id { Divider().padding(.leading, 50) }
			}
		}.padding(.top, 27)
	}
}

struct TaskRow: View {
	let item: DeskItem
	private var color: Color {
		item.pending > 0 ? .brand : item.running ? .success : .secondary
	}

	var body: some View {
		HStack(spacing: 12) {
			Image(systemName: item.pending > 0 ? "hand.raised" : item.running ? "waveform" :
				item.project == nil ? "bubble.left" : "folder")
				.font(.body.weight(.medium))
				.foregroundStyle(color)
				.frame(width: 38, height: 38)
				.background(color.opacity(0.09), in: RoundedRectangle(cornerRadius: 12))
				.accessibilityHidden(true)
			VStack(alignment: .leading, spacing: 4) {
				Text(item.title).font(.body.weight(.medium)).lineLimit(2)
				if item.title != item.workspaceName {
					Text(item.workspaceName).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
				}
			}
			Spacer(minLength: 0)
			Group {
				if item.pending > 0 {
					Text("Needs approval").fontWeight(.medium).foregroundStyle(Color.brand)
				} else if item.running {
					Text("In progress").foregroundStyle(Color.success)
				} else if let event = item.event {
					Text(event.date.formatted(.relative(presentation: .named, unitsStyle: .abbreviated)))
				}
			}.font(.footnote).foregroundStyle(.secondary).lineLimit(2)
		}
		.frame(minHeight: 44).padding(.vertical, 12).contentShape(Rectangle())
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
