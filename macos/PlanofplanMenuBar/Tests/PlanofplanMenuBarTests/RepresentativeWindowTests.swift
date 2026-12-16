import XCTest
@testable import PlanofplanMenuBar

/// 总览行代表窗口:耗尽门控(月额度耗尽时周额度没有意义)与 INV-2180 既有口径的回归。
final class RepresentativeWindowTests: XCTestCase {
    // MARK: - 构造

    /// 走与 app 相同的 JSON 解码路径(Overview → Plan → Window)。
    private func plan(_ adapter: String, _ windows: [[String: Any]]) -> Plan {
        let object: [String: Any] = [
            "slug": adapter, "name": adapter, "adapter": adapter, "status": "ok", "windows": windows,
        ]
        return try! JSONDecoder().decode(Plan.self, from: JSONSerialization.data(withJSONObject: object))
    }

    /// id 为 nil 表示 daemon 没给窗口语义 ID;resetInHours 为 nil 表示没有恢复时刻,负数表示恢复时刻已过。
    private func window(_ id: String?, label: String, _ pct: Double, resetInHours: Double?) -> [String: Any] {
        var object: [String: Any] = ["label": label, "unit": "percent", "percentage": pct]
        if let id { object["window"] = id }
        if let resetInHours {
            object["resetAt"] = Date().timeIntervalSince1970 * 1000 + resetInHours * 3_600_000
        }
        return object
    }

    private func window(_ id: String, _ pct: Double, resetInHours: Double? = 24, label: String? = nil) -> [String: Any] {
        window(id, label: label ?? id, pct, resetInHours: resetInHours)
    }

    private func representative(_ plan: Plan) -> String? {
        PanelView.representativeWindow(for: plan)?.window
    }

    // MARK: - 耗尽门控

    func testMonthlyExhaustedShowsMonthlyRecoveryInsteadOfWeekly() {
        // 2026-12-16 本机 OpenCode Go 形态:月额度耗尽(Rate limited,约 12 天后恢复),周额度还剩 43%
        let plan = plan("opencode-go", [
            window("rolling_5h", 13, resetInHours: 2),
            window("weekly", 57, resetInHours: 98),
            window("monthly", 100, resetInHours: 300),
        ])
        XCTAssertEqual(representative(plan), "monthly")
    }

    func testLatestRecoveringExhaustedWindowGates() {
        // 周与月同时耗尽:月先恢复也没用,要等周;反过来同理
        XCTAssertEqual(representative(plan("kimi", [
            window("rolling_5h", 0, resetInHours: 2),
            window("weekly", 100, resetInHours: 28),
            window("monthly", 100, resetInHours: 4),
        ])), "weekly")
        XCTAssertEqual(representative(plan("kimi", [
            window("rolling_5h", 0, resetInHours: 2),
            window("weekly", 100, resetInHours: 28),
            window("monthly", 100, resetInHours: 300),
        ])), "monthly")
    }

    func testOnlyFiveHourExhaustedShowsFiveHour() {
        XCTAssertEqual(representative(plan("claude", [
            window("rolling_5h", 100, resetInHours: 1),
            window("weekly", 30, resetInHours: 100),
        ])), "rolling_5h")
    }

    func testSimultaneousResetKeepsExistingPriority() {
        XCTAssertEqual(representative(plan("opencode-go", [
            window("rolling_5h", 100, resetInHours: 10),
            window("weekly", 100, resetInHours: 10),
        ])), "weekly")
    }

    func testLongWindowGatesEvenWhenShortWindowRecoversLater() {
        // 5H 要 6 小时后才恢复、月额度 1 小时后恢复:plan 在 5H 恢复前仍然用不了
        XCTAssertEqual(representative(plan("opencode-go", [
            window("rolling_5h", 100, resetInHours: 6),
            window("monthly", 100, resetInHours: 1),
        ])), "rolling_5h")
    }

    func testGatesWithinAdapterSpecificLadders() {
        // Cursor 的 Requests 与 Plan 是并行的两个长周期档;Factory 只看 Standard 组
        XCTAssertEqual(representative(plan("cursor", [
            window("requests", 0, resetInHours: 400),
            window("monthly", 100, resetInHours: 200, label: "Plan"),
        ])), "monthly")
        XCTAssertEqual(representative(plan("factory", [
            window("standard_weekly", 76, resetInHours: 40, label: "Standard Week"),
            window("standard_monthly", 100, resetInHours: 400, label: "Standard Month"),
            window("standard_5h", 0, resetInHours: nil, label: "Standard 5H"),
        ])), "standard_monthly")
        XCTAssertEqual(representative(plan("minimax", [
            window("rolling_5h", 1, resetInHours: 4),
            window("monthly", 100, resetInHours: 200),
        ])), "monthly")
        XCTAssertEqual(representative(plan("glm", [
            window("rolling_5h", 1, resetInHours: 4),
            window("weekly", 20, resetInHours: 98),
            window("monthly", 100, resetInHours: 200),
        ])), "monthly")
    }

    func testGatesInSuffixFallback() {
        // 没有标准窗口 id 的 provider:按 _weekly / _monthly / _5h 后缀认档,同样门控
        XCTAssertEqual(representative(plan("acme", [
            window("acme_weekly", 10, resetInHours: 98),
            window("acme_monthly", 100, resetInHours: 300),
            window("acme_5h", 30, resetInHours: 2),
        ])), "acme_monthly")
    }

    func testExhaustedWindowWhoseResetPassedIsNotAGate() {
        // 恢复时刻已过:下一轮询前额度按 0 看(见 Window.isReset),回到周优先
        XCTAssertEqual(representative(plan("opencode-go", [
            window("weekly", 57, resetInHours: 98),
            window("monthly", 100, resetInHours: -1),
        ])), "weekly")
    }

    func testExhaustedWindowWithoutResetDoesNotGate() {
        // Claude extra usage 的月上限没有恢复时刻,谈不上「恢复窗口」,也不卡主车道
        XCTAssertEqual(representative(plan("claude", [
            window("rolling_5h", 3, resetInHours: 2),
            window("weekly", 40, resetInHours: 100),
            window("monthly", 100, resetInHours: nil),
        ])), "weekly")
    }

    func testSecondaryLanesDoNotGate() {
        // 次级车道耗尽不卡主车道:代表窗口仍是既有口径
        let cases: [(adapter: String, windows: [[String: Any]], expected: String)] = [
            ("glm", [window("rolling_5h", 20, resetInHours: 3), window("mcp", 100, resetInHours: 100)], "rolling_5h"),
            ("minimax", [window("rolling_5h", 20, resetInHours: 3),
                         window("video_weekly", 100, resetInHours: 90, label: "视频·周")], "rolling_5h"),
            ("claude", [window("weekly", 20, resetInHours: 100),
                        window("weekly_fable", 100, resetInHours: 100, label: "Fable Week")], "weekly"),
            ("factory", [window("standard_weekly", 76, resetInHours: 40),
                         window("core_weekly", 100, resetInHours: 200, label: "Core Week")], "standard_weekly"),
            ("agy", [window("gemini_weekly", 20, resetInHours: 168),
                     window("claude_gpt_weekly", 100, resetInHours: 168, label: "Claude/GPT Week")], "gemini_weekly"),
            // 主 weekly / 5H 在场时,Codex 的 extra_* 附加限额(子模型车道)不入选
            ("codex", [window("weekly", 68, resetInHours: 121), window("rolling_5h", 10, resetInHours: 2),
                       window("extra_weekly", 100, resetInHours: 100), window("extra_5h", 100, resetInHours: 1)], "weekly"),
        ]
        for c in cases {
            XCTAssertEqual(representative(plan(c.adapter, c.windows)), c.expected, "adapter \(c.adapter)")
        }
    }

    func testAlternateSourceGatesWhenItIsTheOnlyWindowOfItsKind() {
        // prolite 套餐的 5h 限额只存在于 extra_5h:它就是该档的窗口,耗尽即门控
        XCTAssertEqual(representative(plan("codex", [
            window("weekly", 68, resetInHours: 121),
            window("extra_5h", 100, resetInHours: 1, label: "Spark·5h限额"),
        ])), "extra_5h")
    }

    func testIndexRowSortsExhaustedPlanByItsGate() async {
        let blocked = plan("opencode-go", [window("weekly", 57), window("monthly", 100, resetInHours: 300)])
        let busy = plan("kimi", [window("weekly", 90)])
        XCTAssertEqual(PanelView.sortedIndexRows([0, 1], plans: [busy, blocked]), [1, 0])
        let summary = await PanelView.indexSummaryValue(for: blocked)
        XCTAssertEqual(summary, "100%")
    }

    // MARK: - 既有口径回归(INV-2180,无耗尽窗口)

    func testExistingPriorityIsUnchanged() {
        let cases: [(adapter: String, windows: [[String: Any]], expected: String?)] = [
            ("glm", [window("rolling_5h", 1, resetInHours: 4), window("mcp", 11, resetInHours: 340)], "rolling_5h"),
            ("glm", [window("rolling_5h", 1), window("weekly", 20)], "weekly"),
            ("factory", [window("standard_weekly", 76), window("standard_monthly", 48), window("core_monthly", 33)],
             "standard_weekly"),
            ("factory", [window("standard_monthly", 48), window("standard_5h", 0, resetInHours: nil),
                         window("core_weekly", 0)], "standard_monthly"),
            ("agy", [window("gemini_weekly", 0), window("gemini_rolling_5h", 0), window("claude_gpt_weekly", 0)],
             "gemini_weekly"),
            ("agy", [window("claude_gpt_weekly", 0), window("claude_gpt_rolling_5h", 0)], "claude_gpt_weekly"),
            ("minimax", [window("rolling_5h", 1), window("video_weekly", 0), window("video_rolling_5h", 0)], "rolling_5h"),
            ("claude", [window("rolling_5h", 3), window("weekly", 0), window("weekly_fable", 0)], "weekly"),
            ("cursor", [window("weekly", 10), window("requests", 0), window("monthly", 0), window("rolling_5h", 5)],
             "weekly"),
            ("cursor", [window("requests", 0), window("monthly", 0), window("rolling_5h", 5)], "requests"),
            ("codex", [window("weekly", 68), window("rolling_5h", 10), window("extra_5h", 0)], "weekly"),
            ("codex", [window("local_weekly", 50), window("local_5h", 10)], "local_weekly"),
            ("grok", [window("credits_period", 3)], "credits_period"),
            ("acme", [window("acme_weekly", 10), window("acme_monthly", 20), window("acme_5h", 30)], "acme_weekly"),
            ("deepseek", [], nil),
        ]
        for c in cases {
            XCTAssertEqual(representative(plan(c.adapter, c.windows)), c.expected, "adapter \(c.adapter)")
        }
    }

    /// 枚举各 adapter 窗口全集的每个子集(正序与倒序各一遍,覆盖 first 兜底对顺序的依赖),三种
    /// 读数各跑一遍:未耗尽;已用 100% 但没有待恢复时刻(缺失 / 已过)。这些情况都不触发耗尽门控,
    /// 新实现必须与 INV-2180 的原实现逐一一致。
    func testMatchesLegacyRuleOnEveryWindowSubset() {
        let named: [(id: String?, label: String)] = [
            ("weekly", "Week"), ("local_weekly", "本地周限额"), ("extra_weekly", "Spark·周限额"),
            ("monthly", "Month"), ("requests", "Requests"), ("credits_period", "Credits"),
            ("rolling_5h", "5H"), ("local_5h", "本地5小时限额"), ("extra_5h", "Spark·5h限额"),
        ]
        let universes: [(adapter: String, windows: [(id: String?, label: String)])] = [
            ("glm", [("rolling_5h", "5H"), ("weekly", "Week"), ("monthly", "Month"), ("mcp", "MCP"), (nil, "MCP")]),
            ("factory", [("standard_weekly", "Standard Week"), ("standard_monthly", "Standard Month"),
                         ("standard", "Standard"), ("standard_5h", "Standard 5H"), ("core_weekly", "Core Week"),
                         ("core_monthly", "Core Month"), (nil, "Standard Week")]),
            ("agy", [("gemini_weekly", "Gemini Week"), ("gemini_rolling_5h", "Gemini 5H"),
                     ("claude_gpt_weekly", "Claude/GPT Week"), ("claude_gpt_rolling_5h", "Claude/GPT 5H"),
                     (nil, "Gemini Week")]),
            ("minimax", [("rolling_5h", "5H"), ("weekly", "Week"), ("monthly", "Month"),
                         ("video_rolling_5h", "视频·5H"), ("video_weekly", "视频·周"), (nil, "视频·周")]),
            ("claude", [("rolling_5h", "5H"), ("weekly", "Week"), ("monthly", "Month"),
                        ("weekly_fable", "Fable Week"), (nil, "Week")]),
            ("cursor", [("weekly", "Week"), ("requests", "Requests"), ("monthly", "Plan"), ("rolling_5h", "5H")]),
            ("codex", named),
            ("kimi", named),
            ("acme", [("acme_weekly", "Week"), ("acme_monthly", "Month"), ("acme_5h", "5H"), ("other", "Other")]),
        ]
        for universe in universes {
            let count = universe.windows.count
            for mask in 1..<(1 << count) {
                for reading in 0..<3 {
                    let windows = universe.windows.enumerated().compactMap { index, entry -> [String: Any]? in
                        guard mask & (1 << index) != 0 else { return nil }
                        let pct = reading == 0 ? Double(5 * index + 5) : 100
                        let resetInHours: Double? = reading == 0 ? Double(index + 1) : (reading == 2 ? -1 : nil)
                        return window(entry.id, label: entry.label, pct, resetInHours: resetInHours)
                    }
                    for ordered in [windows, Array(windows.reversed())] {
                        let p = plan(universe.adapter, ordered)
                        let shown = ordered.map { "\($0["window"] ?? "-")/\($0["label"] ?? "")" }.joined(separator: ",")
                        XCTAssertEqual(representative(p), Self.legacyRepresentativeWindow(for: p)?.window,
                                       "\(universe.adapter) 读数 \(reading): \(shown)")
                    }
                }
            }
        }
    }

    /// 可选:对着本机 daemon 的真实数据跑一遍。设置 PLANOFPPLAN_OVERVIEW_JSON=<保存的 /api/overview JSON>
    /// 后运行,打印每个 plan 的代表窗口,并断言与 INV-2180 口径的差异只出现在有耗尽门控窗口的 plan 上。
    func testLiveOverviewProbe() throws {
        guard let path = ProcessInfo.processInfo.environment["PLANOFPPLAN_OVERVIEW_JSON"] else {
            throw XCTSkip("设置 PLANOFPPLAN_OVERVIEW_JSON 后运行")
        }
        let overview = try JSONDecoder().decode(Overview.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
        XCTAssertFalse(overview.plans.isEmpty)
        for p in overview.plans {
            let candidates = PanelView.representativeCandidates(for: p)
            let gate = PanelView.gatingWindow(in: candidates)
            let current = representative(p)
            let legacy = Self.legacyRepresentativeWindow(for: p)?.window
            print(String(format: "%-14@ legacy=%-22@ now=%-22@%@",
                         p.slug, legacy ?? "nil", current ?? "nil", gate == nil ? "" : "  ← 耗尽门控"))
            XCTAssertEqual(current, (gate ?? candidates.first)?.window, p.slug)
            if gate == nil { XCTAssertEqual(current, legacy, p.slug) }
        }
    }

    // MARK: - INV-2180 原实现(对照用,勿随实现一起改)

    private static func legacyRepresentativeWindow(for plan: Plan) -> Window? {
        let pctWindows = plan.windows.filter { $0.effectivePercentage != nil }
        guard !pctWindows.isEmpty else { return nil }

        func byId(_ ids: String...) -> Window? {
            for id in ids {
                if let match = pctWindows.first(where: { $0.window == id }) {
                    return match
                }
            }
            return nil
        }

        switch plan.adapter ?? plan.slug {
        case "glm":
            let main = pctWindows.filter { $0.window != "mcp" && $0.label.uppercased() != "MCP" }
            if let hit = main.first(where: { $0.window == "weekly" })
                ?? main.first(where: { $0.window == "monthly" })
                ?? main.first(where: { $0.window == "rolling_5h" })
                ?? main.first
            {
                return hit
            }
            return pctWindows.first

        case "factory":
            return byId("standard_weekly", "standard_monthly", "standard", "standard_5h")
                ?? pctWindows.first(where: { $0.label.caseInsensitiveCompare("Standard Week") == .orderedSame })
                ?? pctWindows.first

        case "agy", "antigravity":
            return byId("gemini_weekly", "gemini_rolling_5h")
                ?? pctWindows.first(where: { $0.label.caseInsensitiveCompare("Gemini Week") == .orderedSame })
                ?? byId("claude_gpt_weekly", "claude_gpt_rolling_5h")
                ?? pctWindows.first

        case "minimax":
            let main = pctWindows.filter { w in
                guard let id = w.window else { return !w.label.hasPrefix("视频") }
                return !id.hasPrefix("video_")
            }
            return main.first(where: { $0.window == "weekly" })
                ?? main.first(where: { $0.window == "monthly" })
                ?? main.first(where: { $0.window == "rolling_5h" })
                ?? main.first
                ?? pctWindows.first

        case "claude":
            return byId("weekly", "monthly", "rolling_5h")
                ?? pctWindows.first(where: { $0.label.caseInsensitiveCompare("Week") == .orderedSame })
                ?? pctWindows.first

        case "cursor":
            return byId("weekly", "requests", "monthly", "rolling_5h")
                ?? pctWindows.first

        default:
            return byId("weekly", "local_weekly", "extra_weekly", "monthly", "requests", "credits_period", "rolling_5h", "local_5h", "extra_5h")
                ?? pctWindows.first(where: { ($0.window ?? "").hasSuffix("_weekly") })
                ?? pctWindows.first(where: { ($0.window ?? "").hasSuffix("_monthly") })
                ?? pctWindows.first(where: { ($0.window ?? "").hasSuffix("_5h") })
                ?? pctWindows.first
        }
    }
}
