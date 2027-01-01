import Foundation

struct CloudProfile: Decodable {
	struct Usage: Decodable {
		struct Row: Decodable {
			let day: String
			let slot: Int?
			let provider, model: String
			let calls, input, output, cacheRead, cacheWrite: Int
			let cost: Double
		}
		let rows: [Row]
	}
	let user: PizzaUser
	let revision: Int
	let usage: Usage
}

struct UsageReport {
	struct Model: Hashable {
		let provider, name: String
	}

	struct Counts {
		var calls = 0, input = 0, output = 0, cacheRead = 0, cacheWrite = 0
		var cost = 0.0
		var tokens: Int { input + output + cacheRead + cacheWrite }
		var empty: Bool { calls == 0 && tokens == 0 }

		mutating func add(_ other: Self) {
			calls += other.calls
			input += other.input
			output += other.output
			cacheRead += other.cacheRead
			cacheWrite += other.cacheWrite
			cost += other.cost
		}
	}

	struct Summary {
		var total = Counts()
		var models: [Model: Counts] = [:]

		mutating func add(_ counts: Counts, for model: Model) {
			total.add(counts)
			models[model, default: Counts()].add(counts)
		}
	}

	struct Day: Identifiable {
		let id: Date
		var summary = Summary()
	}

	let days: [Day]
	var defaultRange: Int { days.suffix(7).contains { !$0.summary.total.empty } ? 7 : 30 }

	func summary(last count: Int) -> Summary {
		var result = Summary()
		for day in days.suffix(count) {
			for (model, counts) in day.summary.models { result.add(counts, for: model) }
		}
		return result
	}

	init?(rows: [CloudProfile.Usage.Row], now: Date = .now, calendar: Calendar = .current) {
		guard !rows.isEmpty else { return nil }
		let today = calendar.startOfDay(for: now)
		var days = (-29...0).compactMap { offset in
			calendar.date(byAdding: .day, value: offset, to: today).map { Day(id: calendar.startOfDay(for: $0)) }
		}
		var indices: [Date: Int] = [:]
		for index in days.indices { indices[days[index].id] = index }
		// The Worker sends UTC quarter-hours. Keep the original date label for legacy rows.
		let utc = DateFormatter()
		utc.locale = Locale(identifier: "en_US_POSIX")
		utc.timeZone = TimeZone(secondsFromGMT: 0)
		utc.dateFormat = "yyyy-MM-dd"
		let local = utc.copy() as! DateFormatter
		local.timeZone = calendar.timeZone
		var dates: [String: Date] = [:]
		for row in rows {
			let key = row.slot == nil ? "local-" + row.day : row.day
			guard let midnight = dates[key] ?? (row.slot == nil ? local : utc).date(from: row.day) else { continue }
			dates[key] = midnight
			let instant = midnight.addingTimeInterval(Double(row.slot ?? 0) * 900)
			guard let index = indices[calendar.startOfDay(for: instant)] else { continue }
			let counts = Counts(calls: row.calls, input: row.input, output: row.output,
				cacheRead: row.cacheRead, cacheWrite: row.cacheWrite, cost: row.cost)
			if !counts.empty {
				days[index].summary.add(counts, for: Model(provider: row.provider, name: row.model))
			}
		}
		guard days.contains(where: { !$0.summary.total.empty }) else { return nil }
		self.days = days
	}
}
