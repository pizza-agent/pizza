import SwiftUI

// Same 112-point silhouette, expression and palette as apps/web/src/lib/agent-character.ts.
struct PizzaPet: View {
	var smiling = false

	var body: some View {
		Canvas { c, size in
			c.scaleBy(x: size.width / 112, y: size.height / 112)
			let toast = Color(red: 0.93, green: 0.43, blue: 0.12)
			let ink = Color(red: 0.28, green: 0.16, blue: 0.12)
			let slice = Path { p in
				p.move(to: .init(x: 25, y: 19))
				p.addQuadCurve(to: .init(x: 87, y: 19), control: .init(x: 56, y: 9))
				p.addQuadCurve(to: .init(x: 92, y: 39), control: .init(x: 99, y: 23))
				p.addLine(to: .init(x: 67, y: 92))
				p.addQuadCurve(to: .init(x: 45, y: 92), control: .init(x: 56, y: 110))
				p.addLine(to: .init(x: 20, y: 39))
				p.addQuadCurve(to: .init(x: 25, y: 19), control: .init(x: 13, y: 23))
			}
			c.fill(slice, with: .linearGradient(Gradient(colors: [
				Color(red: 1, green: 0.86, blue: 0.34),
				Color(red: 1, green: 0.62, blue: 0.17),
			]), startPoint: .init(x: 56, y: 30), endPoint: .init(x: 56, y: 93)))
			c.stroke(slice, with: .color(toast), lineWidth: 2.2)
			func arc(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ color: Color, _ stroke: CGFloat) {
				let path = Path { p in
					p.move(to: .init(x: x - w, y: y))
					p.addQuadCurve(to: .init(x: x + w, y: y), control: .init(x: x, y: y - h))
				}
				c.stroke(path, with: .color(color), style: StrokeStyle(lineWidth: stroke, lineCap: .round))
			}
			func oval(_ x: CGFloat, _ y: CGFloat, _ rx: CGFloat, _ ry: CGFloat, _ color: Color) {
				c.fill(Path(ellipseIn: .init(x: x - rx, y: y - ry, width: rx * 2, height: ry * 2)), with: .color(color))
			}
			arc(56, 23, 32, 15, toast, 17)
			arc(56, 22, 32, 15, Color(red: 1, green: 0.55, blue: 0.19), 13)
			arc(45, 13, 14, 2, Color.white.opacity(0.55), 3)
			oval(25, 20, 2, 2, .white.opacity(0.6))
			for x: CGFloat in [40, 72] {
				if smiling {
					arc(x, 51, 8, 14, ink, 5)
				} else {
					oval(x, 47, 8, 10.5, ink)
					oval(x - 2.5, 43, 2.9, 3.3, .white)
					oval(x + 3, 50.5, 1.4, 1.4, .white)
				}
				oval(x < 56 ? 34 : 78, 60, 6, 3.6, Color(red: 1, green: 0.47, blue: 0.33))
			}
			arc(56, 59, 7, -9, ink, 3.3)
		}
		.aspectRatio(1, contentMode: .fit)
		.accessibilityHidden(true)
	}
}

// A small, scalable illustration for the main agent. The pet reacts to a tap.
struct PizzaDesk: View {
	@Environment(\.accessibilityReduceMotion) private var reduceMotion
	@State private var smiling = false

	var body: some View {
		ZStack {
			PizzaPet(smiling: smiling)
				.frame(width: 142, height: 142)
				.rotationEffect(.degrees(smiling ? 6 : -9))
				.offset(x: -10, y: smiling && !reduceMotion ? -9 : -5)
				.shadow(color: .orange.opacity(0.17), radius: 6, y: 4)
			Canvas { c, _ in
				let shadow = Color(red: 0.58, green: 0.25, blue: 0.09).opacity(0.17)
				let edge = Color(red: 0.29, green: 0.28, blue: 0.32)
				let silver = Color(red: 0.87, green: 0.88, blue: 0.92)
				c.fill(Path(ellipseIn: CGRect(x: 28, y: 123, width: 157, height: 12)), with: .color(shadow))
				// Cup and handle
				c.stroke(Path(ellipseIn: CGRect(x: 18, y: 103, width: 16, height: 14)),
					with: .color(.orange), lineWidth: 4)
				let cup = Path(roundedRect: CGRect(x: 26, y: 99, width: 30, height: 29), cornerRadius: 7)
				c.fill(cup, with: .color(.white))
				c.stroke(cup, with: .color(.orange), lineWidth: 2)
				c.fill(Path(ellipseIn: CGRect(x: 27, y: 98, width: 28, height: 5)), with: .color(.brown))
				// Laptop deck and lid
				let deck = Path(roundedRect: CGRect(x: 62, y: 122, width: 108, height: 8), cornerRadius: 4)
				c.fill(deck, with: .color(silver))
				c.stroke(deck, with: .color(edge), lineWidth: 2.5)
				c.translateBy(x: 101, y: 76)
				c.concatenate(CGAffineTransform(a: 1, b: 0, c: -0.24, d: 1, tx: 0, ty: 0))
				let lid = Path(roundedRect: CGRect(x: 0, y: 0, width: 85, height: 54), cornerRadius: 6)
				c.fill(lid, with: .linearGradient(Gradient(colors: [silver, Color(red: 0.61, green: 0.63, blue: 0.71)]),
					startPoint: .zero, endPoint: .init(x: 22, y: 54)))
				c.stroke(lid, with: .color(edge), lineWidth: 2.5)
				c.fill(Path(ellipseIn: CGRect(x: 37, y: 22, width: 11, height: 11)), with: .color(.white))
			}
			Image(systemName: "heart.fill").font(.system(size: 10)).foregroundStyle(.orange).offset(x: -59, y: 42)
			Image(systemName: "wind").font(.system(size: 14)).rotationEffect(.degrees(-90))
				.foregroundStyle(.orange.opacity(0.55)).offset(x: -60, y: 14)
			ForEach(0..<3) { i in
				Image(systemName: "sparkle")
					.font(.system(size: [19, 11, 16][i], weight: .bold))
					.foregroundStyle(.orange)
					.offset(x: [-76, 78, 68][i], y: [-30, -43, -23][i])
			}
		}
		.frame(width: 200, height: 145)
		.contentShape(Rectangle())
		.onTapGesture { smiling.toggle() }
		.animation(reduceMotion ? nil : .spring(duration: 0.32), value: smiling)
		.accessibilityHidden(true)
	}
}
