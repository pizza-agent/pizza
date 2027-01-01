import SwiftUI

private func periodLabel(_ count: Int) -> String {
	count == 7 ? String(localized: "Last 7 days") : String(localized: "Last 30 days")
}

private extension UsageReport.Counts {
	var callCount: String { String(localized: "\(calls) calls") }
	var estimate: String {
		cost < 0.0001 ? "<$0.0001" : "$" + cost.formatted(.number.precision(.fractionLength(2...4)))
	}

	func description(for period: String) -> String {
		String(localized: "\(period), \(callCount), \(tokens.formatted()) Tokens")
	}
}

struct UsageLink: View {
	@Environment(CloudClient.self) private var cloud
	@Environment(\.dynamicTypeSize) private var type
	@State private var presented = false
	enum Placement { case directory, bar, account }
	var placement: Placement = .directory
	private var inBar: Bool { placement == .bar }

	var body: some View {
		if let report = cloud.usage {
			let range = report.defaultRange
			let total = report.summary(last: range).total
			Button { presented = true } label: {
				HStack(spacing: inBar ? 8 : 12) {
					if inBar {
						if cloud.usageSyncFailed {
							Image(systemName: "icloud.slash").foregroundStyle(.secondary)
						} else if type <= .xLarge {
							sparkline(report.days.suffix(range), calls: total.tokens == 0)
						}
						VStack(alignment: .leading, spacing: 2) {
							Text(range == 7 ? "All computers · 7d" : "All computers · 30d")
								.font(.caption2).foregroundStyle(.secondary)
							HStack(spacing: 4) {
								if total.tokens > 0 {
									Text(total.tokens, format: .number.notation(.compactName).precision(.significantDigits(1...3)))
									Text("Tokens")
								} else { Text(total.callCount) }
							}.font(.footnote.weight(.semibold)).monospacedDigit()
						}.lineLimit(1).minimumScaleFactor(0.7)
					} else if placement == .account {
						Label("Account usage", systemImage: "chart.bar")
						Spacer()
						if !type.isAccessibilitySize { Text(periodLabel(range)).font(.subheadline).foregroundStyle(.secondary) }
					} else {
						VStack(alignment: .leading, spacing: 6) {
							HStack(spacing: 6) {
								Text("All computers").fontWeight(.medium).foregroundStyle(.primary)
								Text(verbatim: "·")
								Text(periodLabel(range))
								if cloud.usageSyncFailed { Image(systemName: "icloud.slash") }
							}.font(.subheadline).foregroundStyle(.secondary)
							ViewThatFits(in: .horizontal) {
								HStack(alignment: .firstTextBaseline, spacing: 8) { headline(total) }.fixedSize()
								VStack(alignment: .leading, spacing: 4) { headline(total) }
							}
						}
						Spacer(minLength: 0)
						if !type.isAccessibilitySize {
							sparkline(report.days.suffix(range), calls: total.tokens == 0)
						}
					}
					if !inBar { Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(.tertiary) }
				}
				.frame(minHeight: inBar ? 44 : placement == .account ? 32 : 68)
				.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			.accessibilityLabel("Account usage")
			.accessibilityValue(String(localized: "All computers") + ", " + total.description(for: periodLabel(range)))
			.accessibilityIdentifier(placement == .account ? "cloud.account.usage" : "cloud.usage")
			.sheet(isPresented: $presented) { CloudUsageView(range: range) }
		}
	}

	@ViewBuilder private func headline(_ total: UsageReport.Counts) -> some View {
		if total.tokens > 0 {
			HStack(alignment: .firstTextBaseline, spacing: 5) {
				Text(total.tokens, format: .number.notation(.compactName).precision(.significantDigits(1...3)))
					.font(.title.bold()).tracking(-0.7)
				Text("Tokens").font(.subheadline.weight(.medium))
			}
		}
		Text(total.callCount).font(total.tokens > 0 ? .subheadline : .title2.bold())
			.foregroundStyle(total.tokens > 0 ? .secondary : .primary)
	}

	private func sparkline(_ days: ArraySlice<UsageReport.Day>, calls: Bool) -> some View {
		let values = days.map { calls ? $0.summary.total.calls : $0.summary.total.tokens }
		let peak = max(1, values.max() ?? 0)
		return HStack(alignment: .bottom, spacing: days.count == 7 ? (inBar ? 2 : 4) : 1) {
			ForEach(values.indices, id: \.self) { index in
				let value = values[index]
				RoundedRectangle(cornerRadius: 2)
					.fill(value == 0 ? Color.secondary.opacity(0.2) : Color.brand.opacity(index == values.count - 1 ? 1 : 0.52))
					.frame(height: max(2, (inBar ? 23 : 35) * CGFloat(value) / CGFloat(peak)))
			}
		}.frame(width: inBar ? 42 : 78, height: inBar ? 23 : 35).accessibilityHidden(true)
	}
}

private struct CloudUsageView: View {
	@Environment(CloudClient.self) private var cloud
	@Environment(\.dismiss) private var dismiss
	@State var range: Int
	@State private var selected: Date?

	var body: some View {
		NavigationStack {
			ScrollView {
				if let report = cloud.usage {
					let days = report.days.suffix(range)
					let day = days.first { $0.id == selected }
					let period = report.summary(last: range)
					let summary = day?.summary ?? period
					VStack(alignment: .leading, spacing: 24) {
						Label("All computers on this account", systemImage: "desktopcomputer")
							.font(.subheadline.weight(.medium)).foregroundStyle(.secondary).accessibilityIdentifier("usage.scope")
						Picker("Period", selection: $range) {
							Text("Last 7 days").tag(7)
							Text("Last 30 days").tag(30)
						}.pickerStyle(.segmented).onChange(of: range) { selected = nil }
						if cloud.usageSyncFailed { Text("Couldn’t sync usage. Pull down to refresh.").font(.footnote).foregroundStyle(.secondary) }
						totals(summary.total, day: day, days: days)
						if !period.total.empty {
							UsageChart(days: days, calls: period.total.tokens == 0, selected: $selected)
						}
						if summary.total.empty {
							Text("No usage in this period.").foregroundStyle(.secondary)
						} else {
							Divider()
							models(summary)
							if summary.total.tokens > 0 {
								Divider()
								breakdown(summary.total)
							}
						}
						Text(cloud.isDemo ? String(localized: "Sample usage for the demo.") :
							String(localized: "Includes calls synced from all computers while signed in, in your iPhone’s time zone. Earlier local history stays on your computer."))
							.font(.footnote).foregroundStyle(.secondary)
					}
					.padding(.horizontal, 22).padding(.vertical, 18)
					.onChange(of: report.days.last?.id) { selected = nil }
				}
			}
			.refreshable { await cloud.sync() }
			.task { await cloud.refreshUsageIfNeeded() }
			.navigationTitle("Account usage")
			.navigationBarTitleDisplayMode(.inline)
			.toolbar {
				ToolbarItem(placement: .confirmationAction) {
					Button("Done") { dismiss() }.accessibilityIdentifier("usage.done")
				}
			}
		}
	}

	private func totals(_ total: UsageReport.Counts, day: UsageReport.Day?, days: ArraySlice<UsageReport.Day>) -> some View {
		let period = day?.id.formatted(.dateTime.month().day().weekday()) ??
			Date.IntervalFormatStyle().month(.abbreviated).day().format(days[days.startIndex].id..<days[days.endIndex - 1].id)
		return VStack(alignment: .leading, spacing: 6) {
			HStack {
				Text(period).foregroundStyle(.secondary)
				Spacer()
				if day != nil {
					Button { selected = nil } label: {
						Label(periodLabel(range), systemImage: "xmark.circle.fill")
					}.accessibilityIdentifier("usage.reset")
				}
			}.font(.subheadline.weight(.medium))
			VStack(alignment: .leading, spacing: 6) {
				HStack(alignment: .firstTextBaseline, spacing: 8) {
					Text(total.tokens.formatted()).font(.largeTitle.bold()).tracking(-0.8).monospacedDigit()
						.lineLimit(1).minimumScaleFactor(0.55)
					Text("Tokens").foregroundStyle(.secondary)
				}
				HStack(spacing: 8) {
					Text(total.callCount)
					if total.cost > 0 {
						Text(verbatim: "·")
						Text("Est. \(total.estimate)")
					}
				}.font(.subheadline).foregroundStyle(.secondary)
			}
			.accessibilityElement(children: .combine)
			.accessibilityLabel(total.description(for: period))
			.accessibilityValue(total.cost > 0 ? String(localized: "Est. \(total.estimate)") : "")
			.accessibilityIdentifier("cloud.usage.total")
		}
	}

	private func models(_ summary: UsageReport.Summary) -> some View {
		let rows = summary.models.sorted {
			if $0.value.tokens != $1.value.tokens { return $0.value.tokens > $1.value.tokens }
			if $0.value.calls != $1.value.calls { return $0.value.calls > $1.value.calls }
			return ($0.key.name, $0.key.provider) < ($1.key.name, $1.key.provider)
		}
		return VStack(alignment: .leading, spacing: 18) {
			HStack(alignment: .firstTextBaseline) {
				Text("By model").font(.headline)
				Spacer()
				Text("Tokens").font(.caption).foregroundStyle(.secondary)
			}
			ForEach(rows, id: \.key) { model, counts in
				VStack(spacing: 6) {
					HStack(alignment: .firstTextBaseline) {
						Text(verbatim: model.name).fontWeight(.medium)
						Spacer()
						Text(counts.tokens.formatted()).monospacedDigit()
					}
					HStack(alignment: .firstTextBaseline) {
						Text(verbatim: model.provider)
						Spacer()
						Text(counts.callCount)
						if counts.cost > 0 { Text(counts.estimate) }
					}.font(.footnote).foregroundStyle(.secondary)
					if summary.total.tokens > 0 {
						ProgressView(value: Double(counts.tokens), total: Double(summary.total.tokens))
							.tint(.brand).accessibilityHidden(true)
					}
				}.accessibilityElement(children: .combine)
			}
		}
	}

	private func breakdown(_ total: UsageReport.Counts) -> some View {
		VStack(alignment: .leading, spacing: 13) {
			Text("Token breakdown").font(.headline).padding(.bottom, 3)
			count("Input", total.input)
			count("Output", total.output)
			count("Cache reads", total.cacheRead)
			count("Cache writes", total.cacheWrite)
		}
	}

	@ViewBuilder private func count(_ label: LocalizedStringKey, _ value: Int) -> some View {
		if value > 0 {
			LabeledContent { Text(value.formatted()).monospacedDigit().foregroundStyle(.primary) } label: {
				Text(label).foregroundStyle(.secondary)
			}.font(.subheadline)
		}
	}
}

private struct UsageChart: View {
	let days: ArraySlice<UsageReport.Day>
	let calls: Bool
	@Binding var selected: Date?
	@State private var width: CGFloat = 0

	private var week: Bool { days.count == 7 }
	private let height: CGFloat = 116

	var body: some View {
		let values = days.map { calls ? $0.summary.total.calls : $0.summary.total.tokens }
		let peak = max(1, values.max() ?? 0)
		VStack(spacing: 8) {
			HStack(alignment: .bottom, spacing: 0) {
				ForEach(Array(days.enumerated()), id: \.element.id) { index, day in
					column(day, index: index, value: values[index], peak: peak)
				}
			}
			.background(alignment: .top) {
				VStack(spacing: 0) { Divider(); Spacer(); Divider(); Spacer(); Divider() }
					.opacity(0.55).frame(height: height)
			}
			.overlay(alignment: .topTrailing) {
				Group {
					if calls { Text("\(peak) calls") }
					else { Text(peak, format: .number.notation(.compactName).precision(.significantDigits(1...3))) }
				}
				.font(.caption2).foregroundStyle(.secondary)
				.alignmentGuide(.top) { $0.height + 4 }
				.allowsHitTesting(false)
			}
			.onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
			.simultaneousGesture(DragGesture(minimumDistance: 18).onChanged { gesture in
				guard width > 0, abs(gesture.translation.width) > abs(gesture.translation.height) else { return }
				let index = Int(gesture.location.x / width * CGFloat(days.count))
				selected = days[days.startIndex + min(max(index, 0), days.count - 1)].id
			})
			.sensoryFeedback(.selection, trigger: selected)
			if !week {
				HStack {
					if let first = days.first { Text(first.id, format: .dateTime.month().day()) }
					Spacer()
					Text(days[days.startIndex + days.count / 2].id, format: .dateTime.month().day())
					Spacer()
					Text("Today")
				}.font(.caption).foregroundStyle(.secondary)
			}
		}
	}

	private func column(_ day: UsageReport.Day, index: Int, value: Int, peak: Int) -> some View {
		let label = Calendar.current.isDateInToday(day.id) ? String(localized: "Today") :
			day.id.formatted(.dateTime.weekday(.abbreviated))
		let highlighted = day.id == selected
		let opacity = selected == nil ? (day.id == days.last?.id ? 1.0 : 0.64) : (highlighted ? 1.0 : 0.24)
		let tint = value == 0 && !highlighted ? Color.secondary.opacity(0.15) : Color.brand.opacity(opacity)
		return Button { selected = highlighted ? nil : day.id } label: {
			VStack(spacing: 8) {
				RoundedRectangle(cornerRadius: week ? 5 : 2)
					.fill(tint)
					.frame(height: max(2, height * CGFloat(value) / CGFloat(peak)))
					.padding(.horizontal, week ? 11 : 1.5)
					.frame(maxWidth: .infinity, minHeight: height, alignment: .bottom)
					.background(highlighted ? Color.brand.opacity(0.08) : Color.clear, in: RoundedRectangle(cornerRadius: 6))
				if week {
					Text(label).font(.caption).foregroundStyle(highlighted ? Color.brand : .secondary)
						.lineLimit(1).minimumScaleFactor(0.7)
				}
			}.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.accessibilityLabel(day.summary.total.description(for: day.id.formatted(.dateTime.month().day())))
		.accessibilityIdentifier("usage.day.\(index)")
		.accessibilityAddTraits(highlighted ? .isSelected : [])
	}
}
