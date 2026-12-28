import Foundation

func parseISO(_ timestamp: String?) -> Date? {
    guard let timestamp else { return nil }
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = fractional.date(from: timestamp) { return date }
    return ISO8601DateFormatter().date(from: timestamp)
}

func compactTokens(_ n: Double?, lifetime: Bool = false) -> String {
    guard let n, n.isFinite else { return "—" }
    let sign = n < 0 ? "-" : ""
    let v = abs(n)
    func q(_ divisor: Double, _ suffix: String) -> String {
        let x = v / divisor
        let digits = lifetime ? 2 : (x >= 100 ? 0 : (x >= 10 ? 1 : 2))
        var s = String(format: "%.\(digits)f", x)
        if s.contains(".") {
            while s.hasSuffix("0") { s.removeLast() }
            if s.hasSuffix(".") { s.removeLast() }
        }
        return sign + s + suffix
    }
    if v >= 1e12 { return q(1e12, "T") }
    if v >= 1e9 { return q(1e9, "B") }
    if v >= 1e6 { return q(1e6, "M") }
    if v >= 1e3 { return q(1e3, "K") }
    if v.rounded() == v { return sign + String(Int(v)) }
    return sign + String(format: "%.1f", v)
}

enum StatusPresentation {
    static let lifetimeKey = "showLifetimeTokens"

    static func lifetimeTitle(_ count: Double?, demo: Bool, stale: Bool) -> String {
        guard let count = usageValue(count) else { return "TF —" }
        let title = compactTokens(count, lifetime: true) + " total"
        return (demo ? "Demo " : "") + title + (stale ? " · stale" : "")
    }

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
