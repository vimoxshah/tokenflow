import Foundation

func parseISO(_ timestamp: String?) -> Date? {
    guard let timestamp else { return nil }
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = fractional.date(from: timestamp) { return date }
    return ISO8601DateFormatter().date(from: timestamp)
}

enum StatusPresentation {
    /// Match the CLI's current-clock freshness rule (core/live-status.js).
    /// Unparseable timestamps cannot establish freshness.
    static func freshness(lastRefresh: String?, staleAfterMs: Double?, at now: Date) -> (ageMs: Double?, stale: Bool) {
        guard let refresh = parseISO(lastRefresh) else { return (nil, true) }
        let ageMs = max(0, now.timeIntervalSince(refresh) * 1_000)
        let limitMs = staleAfterMs.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil } ?? 600_000
        return (ageMs, ageMs > limitMs)
    }

    /// The watcher evaluates stored usage; a verdict is not an enforcement event.
    static func guardAlertHeadline(level: String?) -> String {
        switch level {
        case "block": return "Session reached a guard cap."
        case "warn": return "Guard is warning about a session."
        case "ok": return "No guard warning in this snapshot."
        default: return "Guard status unavailable."
        }
    }

    static func usageValue(_ value: Double?) -> Double? {
        value.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
    }

    /// No model window or policy cap is inferred from the token count.
    static func contextRatio(tokens: Double?, declaredCap: Double?) -> Double? {
        guard let tokens = usageValue(tokens), let cap = usageValue(declaredCap), cap > 0 else { return nil }
        return min(1, tokens / cap)
    }

    static func pricingCoverageLabel(_ coverage: Double?) -> String? {
        guard let coverage = usageValue(coverage), coverage < 1 else { return nil }
        // A rounded 100% would imply complete pricing.
        let pct = min(99, Int((coverage * 100).rounded()))
        return "\(pct)% priced"
    }
}
