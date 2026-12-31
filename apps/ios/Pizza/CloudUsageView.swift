import SwiftUI

/// The caller omits the entire section when all seven local days are empty.
struct CloudUsageView: View {
	let days: [CloudProfile.Day]
	@State private var selected: Date?
	@Environment(\.accessibilityReduceMotion) private var reduceMotion
	private let weekdays = ["日", "一", "二", "三", "四", "五", "六"]

	private var chosen: CloudProfile.Day? { days.first { $0.id == selected } }
	private var calls: Int { chosen?.calls ?? days.reduce(0) { $0 + $1.calls } }
	private var tokens: Int { chosen?.tokens ?? days.reduce(0) { $0 + $1.tokens } }
	private var peak: Int { days.map(\.tokens).max() ?? 0 }
	private var period: String {
		guard let chosen else { return "近 7 天" }
		return chosen.id.formatted(.dateTime.month(.defaultDigits).day().locale(Locale(identifier: "zh_CN")))
	}

	var body: some View {
		VStack(spacing: 18) {
			HStack {
				Label("账号用量", systemImage: "chart.bar.fill")
					.font(.subheadline.weight(.semibold))
					.labelStyle(UsageLabel())
				Spacer()
				Button {
					selected = nil
				} label: {
					HStack(spacing: 4) {
						Text(period)
						if chosen != nil { Image(systemName: "xmark.circle.fill") }
					}.font(.caption.weight(.medium)).foregroundStyle(Color.brand)
						.padding(.horizontal, 10).padding(.vertical, 5).background(Color.brand.opacity(0.09), in: Capsule())
				}.buttonStyle(.plain).allowsHitTesting(chosen != nil).accessibilityHidden(chosen == nil)
			}
			HStack(alignment: .firstTextBaseline, spacing: 6) {
				Text(tokens.formatted()).font(.system(.title, design: .rounded).bold())
					.monospacedDigit().lineLimit(1).minimumScaleFactor(0.55)
				Text("Tokens").font(.caption).foregroundStyle(.secondary)
				Spacer(minLength: 4)
				Text("\(calls.formatted()) 次调用").font(.subheadline.weight(.medium))
					.foregroundStyle(.secondary).monospacedDigit()
			}
			.accessibilityElement(children: .ignore)
			.accessibilityLabel("\(period)，\(calls) 次调用，\(tokens) Tokens")
			.accessibilityIdentifier("cloud.usage.total")
			HStack(alignment: .bottom, spacing: 0) {
				ForEach(days) { day in
					column(day)
				}
			}
		}
		.padding(20)
		.background(.background, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
		.animation(reduceMotion ? nil : .easeInOut(duration: 0.18), value: selected)
		.onChange(of: days.last?.id) { selected = nil }
	}

	private func column(_ day: CloudProfile.Day) -> some View {
		let today = Calendar.current.isDateInToday(day.id)
		let label = today ? "今天" : "周" + weekdays[Calendar.current.component(.weekday, from: day.id) - 1]
		let highlighted = chosen == nil ? today : chosen?.id == day.id
		let value = peak > 0 ? day.tokens : day.calls
		let total = peak > 0 ? peak : days.map(\.calls).max() ?? 0
		let height = value == 0 ? 0 : max(5, 64 * CGFloat(value) / CGFloat(max(1, total)))
		return Button {
			selected = day.id == selected ? nil : day.id
		} label: {
			VStack(spacing: 9) {
				ZStack(alignment: .bottom) {
					Capsule().fill(Color.surface.opacity(0.65)).frame(height: 64)
					Capsule().fill(Color.brand.gradient).opacity(highlighted ? 1 : 0.54).frame(height: height)
				}
				.frame(width: 18)
				Text(label).font(.caption2.weight(highlighted ? .bold : .regular))
					.foregroundStyle(highlighted ? Color.brand : .secondary)
			}
			.frame(maxWidth: .infinity).contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.accessibilityLabel("\(label)，\(day.calls) 次调用，\(day.tokens) Tokens")
		.accessibilityAddTraits(chosen?.id == day.id ? .isSelected : [])
	}
}

private struct UsageLabel: LabelStyle {
	func makeBody(configuration: Configuration) -> some View {
		HStack(spacing: 8) {
			configuration.icon.foregroundStyle(Color.brand)
			configuration.title
		}
	}
}
