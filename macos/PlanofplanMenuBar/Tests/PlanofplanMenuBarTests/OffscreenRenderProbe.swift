import AppKit
import XCTest
@testable import PlanofplanMenuBar

/// 可选:用本机 daemon 的真实数据离屏渲染总览页,供目检。设置
/// PLANOFPPLAN_OVERVIEW_JSON=<保存的 /api/overview JSON> 后运行,输出到
/// PLANOFPPLAN_RENDER_OUT(默认 /tmp/pop-index.png,2x)。
final class OffscreenRenderProbe: XCTestCase {
    @MainActor func testRenderIndexPage() throws {
        guard let path = ProcessInfo.processInfo.environment["PLANOFPPLAN_OVERVIEW_JSON"] else {
            throw XCTSkip("设置 PLANOFPPLAN_OVERVIEW_JSON 后运行")
        }
        let out = ProcessInfo.processInfo.environment["PLANOFPPLAN_RENDER_OUT"] ?? "/tmp/pop-index.png"
        _ = NSApplication.shared
        let overview = try JSONDecoder().decode(Overview.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
        let view = PanelView(plans: overview.plans, usage: nil)
        let bounds = view.bounds
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(bounds.width * 2), pixelsHigh: Int(bounds.height * 2),
                                   bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                   colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        rep.size = bounds.size
        view.cacheDisplay(in: bounds, to: rep)
        try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
        print(String(format: "rendered %.0fx%.0f pt -> %@", bounds.width, bounds.height, out))
    }
}
