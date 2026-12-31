import SwiftUI

struct HomeView: View {
	@Environment(DemoStore.self) private var store
	@State private var review: SessionEvent?

	var body: some View {
		ScrollView {
			VStack(spacing: 0) {
				Masthead()
				VStack(alignment: .leading, spacing: 25) {
					if store.offline { OfflineBanner() }
					if !store.pending.isEmpty {
						VStack(alignment: .leading, spacing: 13) {
							Text("Needs your approval").font(.title3.bold())
							ForEach(store.pending) { event in
								ApprovalCard(event: event, showSession: true) { review = event }
							}
						}
					}
					VStack(alignment: .leading, spacing: 6) {
						Text("Recent conversations").font(.title3.bold())
						ForEach(store.recent.filter { session in
							!store.pending.contains { $0.session == session.id }
						}) { session in
							SessionRow(session: session)
						}
					}
				}
				.padding(.horizontal, 20)
				.padding(.vertical, 26)
			}
		}
		.background(alignment: .top) {
			headerColor.frame(height: 130).ignoresSafeArea()
		}
		.toolbar(.hidden, for: .navigationBar)
		.sheet(item: $review) { event in ReviewView(event: event) }
	}
}

let headerColor = Color(uiColor: UIColor { traits in
	traits.userInterfaceStyle == .dark
		? UIColor(red: 0.16, green: 0.12, blue: 0.10, alpha: 1)
		: UIColor(red: 1, green: 0.97, blue: 0.90, alpha: 1)
})

private struct Masthead: View {
	@Environment(DemoStore.self) private var store
	@Environment(\.dynamicTypeSize) private var type
	@Environment(\.colorScheme) private var scheme

	private var greeting: String {
		switch Calendar.current.component(.hour, from: Date()) {
		case 5..<11: String(localized: "Good morning")
		case 11..<14: String(localized: "Hello")
		case 14..<18: String(localized: "Good afternoon")
		default: String(localized: "Good evening")
		}
	}

	var body: some View {
		VStack(spacing: 0) {
			HStack {
				Text("Pizza").font(.system(.title, design: .rounded, weight: .black))
					.tracking(-1.2)
				Spacer()
				ComputerButton()
			}
			.padding(.top, 2)

			ZStack(alignment: .leading) {
				if !type.isAccessibilitySize {
					GeometryReader { proxy in
						let factor = min(1.03, proxy.size.width / 354)
						PizzaDesk()
							.scaleEffect(factor, anchor: .bottomTrailing)
							.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
							.offset(x: 18, y: 3)
					}
				}
				VStack(alignment: .leading, spacing: 10) {
					Text("\(greeting), \(store.owner.rawValue)")
						.font(.system(.title, design: .rounded, weight: .bold))
						.tracking(-0.7)
					Text(summary)
						.font(.system(.subheadline, design: .rounded, weight: .medium))
						.foregroundStyle(.primary.opacity(0.67))
				}
				.minimumScaleFactor(0.8)
				.frame(maxWidth: .infinity, alignment: .leading)
				.padding(.trailing, type.isAccessibilitySize ? 0 : 162)
				.padding(.vertical, 20)
			}
			.frame(minHeight: 143)

			NavigationLink(value: Route.chat(store.main.id)) {
				HStack(spacing: 12) {
					Image(systemName: "sparkles").font(.title3.weight(.medium)).foregroundStyle(Color.brand)
					Text("Message Pizza…").foregroundStyle(.secondary)
					Spacer()
					Image(systemName: "arrow.up")
						.font(.body.bold()).foregroundStyle(Color.canvas)
						.frame(width: 36, height: 36)
						.background(.primary, in: Circle())
				}
				.padding(.leading, 18).padding(.trailing, 10)
				.frame(minHeight: 56)
				.background(scheme == .dark ? Color.surface : .canvas, in: Capsule())
				.overlay(Capsule().stroke(.primary.opacity(0.07)))
				.shadow(color: .black.opacity(0.065), radius: 9, y: 4)
			}
			.buttonStyle(.plain)
			.accessibilityLabel("Message Pizza")
		}
		.padding(.horizontal, 20)
		.background {
			LinearGradient(colors: [headerColor, .orange.opacity(0.20), .canvas],
				startPoint: .top, endPoint: .bottom)
				.background(Color.canvas)
				.overlay(alignment: .bottom) {
					Tablecloth().padding(.bottom, 25)
				}
		}
	}

	private var summary: String {
		if store.offline { return String(localized: "Last synced conversations") }
		if store.pending.isEmpty { return store.running.isEmpty ? String(localized: "All caught up") : String(localized: "\(store.running.count) in progress") }
		if store.running.isEmpty { return String(localized: "\(store.pending.count) awaiting review") }
		return String(localized: "\(store.running.count) running · \(store.pending.count) pending")
	}
}

struct Tablecloth: View {
	var body: some View {
		Canvas { c, size in
			let side = CGFloat(20)
			for row in 0..<5 {
				for col in 0...Int(size.width / side) where (row + col).isMultiple(of: 2) {
					let tile = CGRect(x: CGFloat(col) * side, y: CGFloat(row) * 12, width: side, height: 12)
					c.fill(Path(tile), with: .color(.orange.opacity(0.12)))
				}
			}
		}
		.frame(height: 60)
		.mask(LinearGradient(colors: [.clear, .black, .clear], startPoint: .top, endPoint: .bottom))
	}
}
