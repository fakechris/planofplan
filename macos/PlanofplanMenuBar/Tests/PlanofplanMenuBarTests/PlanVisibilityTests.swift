import XCTest
@testable import PlanofplanMenuBar

/// 菜单栏下拉的展示过滤(INV-3307):停用与隐藏的 plan 都不展示。
/// 两个状态由 daemon 随 /api/overview 下发;旧 daemon 不返回时按「启用且未隐藏」处理。
final class PlanVisibilityTests: XCTestCase {
    /// 走与 app 相同的 JSON 解码路径;状态字段缺省表示 daemon 没有下发。
    private func plan(_ slug: String, enabled: Bool? = nil, hidden: Bool? = nil) -> Plan {
        var object: [String: Any] = ["slug": slug, "name": slug, "adapter": slug, "status": "ok", "windows": []]
        if let enabled { object["enabled"] = enabled }
        if let hidden { object["hidden"] = hidden }
        return try! JSONDecoder().decode(Plan.self, from: JSONSerialization.data(withJSONObject: object))
    }

    func test启用且未隐藏时展示() {
        XCTAssertTrue(plan("a", enabled: true, hidden: false).isShownInPanel)
    }

    func test停用的plan不展示() {
        XCTAssertFalse(plan("a", enabled: false, hidden: false).isShownInPanel)
        XCTAssertFalse(plan("a", enabled: false, hidden: true).isShownInPanel)
    }

    func test隐藏的plan不展示() {
        XCTAssertFalse(plan("a", enabled: true, hidden: true).isShownInPanel)
    }

    func test旧daemon没有下发状态字段时按展示处理() {
        XCTAssertTrue(plan("a").isShownInPanel)
        XCTAssertTrue(plan("a", enabled: true).isShownInPanel)
        XCTAssertTrue(plan("a", hidden: false).isShownInPanel)
    }

    func test过滤保持原有顺序() {
        let plans = [
            plan("a", enabled: true, hidden: false),
            plan("b", enabled: true, hidden: true),
            plan("c"),
            plan("d", enabled: false),
        ]
        XCTAssertEqual(plans.filter(\.isShownInPanel).map(\.slug), ["a", "c"])
    }
}
