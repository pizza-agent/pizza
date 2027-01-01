import SwiftUI

extension Color {
	static let desk = Color(uiColor: UIColor { traits in
		traits.userInterfaceStyle == .dark ? .black : UIColor(red: 0.967, green: 0.966, blue: 0.957, alpha: 1)
	})
	static let paper = Color(uiColor: .secondarySystemGroupedBackground)
}

struct BrowserFilter {
	var searching = false
	var query = ""
	var term: String { searching ? query.trimmingCharacters(in: .whitespacesAndNewlines) : "" }
}

struct BrowserHeading: View {
	@Environment(CloudClient.self) private var cloud
	let title: LocalizedStringKey
	let prompt: LocalizedStringKey
	@Binding var filter: BrowserFilter

	var body: some View {
		Group {
			if filter.searching {
				BrowserSearch(prompt: prompt, query: $filter.query, cancel: { filter = BrowserFilter() })
					.frame(minHeight: 48)
			} else {
				ViewThatFits(in: .horizontal) {
					HStack(spacing: 8) {
						heading
						Spacer(minLength: 2)
						computer
						searchButton
					}
					VStack(alignment: .leading, spacing: 0) {
						HStack { heading; Spacer(); searchButton }
						computer
					}
				}
				.frame(minHeight: 48)
			}
		}
		.padding(.horizontal, 20).padding(.top, 10).padding(.bottom, 14)
	}

	private var heading: some View {
		Text(title).font(.largeTitle.bold()).tracking(-0.8).lineLimit(1).minimumScaleFactor(0.72)
	}

	private var computer: some View {
		Button { cloud.presentingComputers = true } label: {
			HStack(spacing: 6) {
				Circle().fill(cloud.connected ? Color.success : .secondary).frame(width: 7, height: 7)
				Text(cloud.selected?.name ?? "").lineLimit(1).truncationMode(.middle)
				Image(systemName: "chevron.down").font(.caption2.bold())
			}.font(.subheadline.weight(.medium))
				.frame(minHeight: 44).contentShape(Rectangle())
		}.buttonStyle(.plain).accessibilityIdentifier("cloud.switch")
	}

	private var searchButton: some View {
		Button { filter.searching = true } label: {
			Image(systemName: "magnifyingglass").font(.body.weight(.medium))
				.frame(width: 44, height: 44).contentShape(Rectangle())
		}.buttonStyle(.plain).accessibilityLabel(Text(prompt)).accessibilityIdentifier("browser.search")
			.padding(.trailing, -9)
	}
}

struct BrowserSearch: View {
	let prompt: LocalizedStringKey
	@Binding var query: String
	var cancel: (() -> Void)?
	@FocusState private var editing: Bool

	var body: some View {
		HStack(spacing: 12) {
			field
			if let cancel {
				Button("Cancel") {
					editing = false
					cancel()
				}.accessibilityIdentifier("browser.cancel")
			}
		}
	}

	private var field: some View {
		HStack(spacing: 8) {
			Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
			TextField(prompt, text: $query)
				.accessibilityIdentifier("browser.query")
				.autocorrectionDisabled().textInputAutocapitalization(.never)
				.submitLabel(.search).focused($editing)
			if !query.isEmpty {
				Button {
					query = ""
					editing = true
				} label: {
					Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary).frame(width: 32, height: 40)
				}.accessibilityLabel("Clear search").accessibilityIdentifier("browser.clear")
			}
		}
		.padding(.horizontal, 12).frame(minHeight: 42)
		.background(Color.primary.opacity(0.055), in: RoundedRectangle(cornerRadius: 13))
		.onAppear { if cancel != nil { editing = true } }
	}
}

struct BrowserSection<Content: View>: View {
	let title: LocalizedStringKey
	let count: Int
	@ViewBuilder let content: () -> Content

	var body: some View {
		VStack(alignment: .leading, spacing: 10) {
			HStack(alignment: .firstTextBaseline, spacing: 7) {
				Text(title).font(.subheadline.weight(.semibold))
				Text(count.formatted()).font(.footnote.weight(.medium)).monospacedDigit().foregroundStyle(.secondary)
			}
			.foregroundStyle(.secondary)
			.padding(.horizontal, 5)
			.accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
			VStack(spacing: 0) { content() }
				.background(Color.paper, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
		}
	}
}

struct BrowseRowStyle: ButtonStyle {
	@Environment(\.isEnabled) private var enabled

	func makeBody(configuration: Configuration) -> some View {
		configuration.label
			.padding(.horizontal, 16).padding(.vertical, 14)
			.frame(maxWidth: .infinity, alignment: .leading)
			.contentShape(Rectangle())
			.background(Color.primary.opacity(configuration.isPressed ? 0.055 : 0), in: RoundedRectangle(cornerRadius: 16))
			.opacity(enabled ? 1 : 0.6)
	}
}

struct BrowserTime: View {
	let date: Date
	var body: some View {
		Group {
			if Calendar.current.isDateInToday(date) {
				Text(date, style: .time)
			} else if Calendar.current.isDateInYesterday(date) {
				Text("Yesterday")
			} else {
				Text(date, format: .dateTime.month(.abbreviated).day())
			}
		}
		.font(.footnote.monospacedDigit()).foregroundStyle(.secondary)
	}
}

struct ConversationMark: View {
	let running: Bool
	let pending: Bool
	let event: CloudActivity?

	var body: some View {
		Group {
			if pending {
				Image(systemName: "pause.circle.fill").foregroundStyle(Color.brand)
			} else if running {
				ZStack {
					Circle().stroke(Color.success.opacity(0.2), lineWidth: 2.3)
					Circle().trim(from: 0.04, to: 0.76)
						.stroke(Color.success, style: StrokeStyle(lineWidth: 2.3, lineCap: .round))
					Circle().fill(Color.success).frame(width: 5, height: 5)
				}.frame(width: 15, height: 15)
			} else if let event, ["failed", "stopped", "denied", "toolFailed", "finished", "branch"].contains(event.kind) {
				Image(systemName: event.icon).foregroundStyle(event.kind == "finished" ? Color.secondary : event.tint)
			} else {
				Image(systemName: "bubble.left").foregroundStyle(.secondary)
			}
		}
		.font(.body.weight(.medium)).frame(width: 20, height: 22)
	}
}

struct ConversationRow: View {
	let title: String
	var workspace: String?
	let running: Bool
	let pending: Bool
	let event: CloudActivity?
	var current = false
	var grouped = false

	var body: some View {
		HStack(alignment: .top, spacing: 12) {
			ConversationMark(running: running, pending: pending, event: event)
				.accessibilityHidden(!running || pending || !grouped).accessibilityLabel("In progress")
			VStack(alignment: .leading, spacing: 6) {
				HStack(alignment: .firstTextBaseline, spacing: 10) {
					Text(verbatim: title).font(.body.weight(.semibold)).lineLimit(2)
					Spacer(minLength: 0)
					if pending {
						Text("Needs approval").font(.footnote.weight(.medium)).foregroundStyle(Color.brand)
					} else if let event {
						BrowserTime(date: event.date)
					}
				}
				HStack(spacing: 6) {
					if let workspace {
						Text(verbatim: workspace).lineLimit(1).truncationMode(.middle)
					}
					if current {
						Label("Current on desktop", systemImage: "desktopcomputer")
					}
					if running && !pending && !grouped {
						if current || workspace != nil { Text(verbatim: "·") }
						Text("In progress").foregroundStyle(Color.success)
					} else if let event, !pending, workspace == nil || event.kind == "file" || event.kind == "failed" || event.kind == "stopped" {
						if workspace != nil || current { Text(verbatim: "·") }
						Text(verbatim: event.label).lineLimit(1).truncationMode(.middle)
						ChangeCount(event: event)
					}
				}
				.font(.subheadline).foregroundStyle(.secondary)
			}
		}.frame(minHeight: 32)
	}
}

struct TaskRow: View {
	let item: DeskItem
	var grouped = false

	var body: some View {
		ConversationRow(title: item.title, workspace: item.title == item.workspaceName ? nil : item.workspaceName,
			running: item.running, pending: item.pending > 0, event: item.event, grouped: grouped)
	}
}
