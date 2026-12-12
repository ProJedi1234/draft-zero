import SwiftUI

struct LorebookOriginBadge: View {
    let title: String

    var body: some View {
        LorebookEntryBadge(title: title, systemImage: "sparkles", isProminent: false)
    }

    static func title(for entry: LorebookEntry) -> String? {
        guard entry.origin == .auto else { return nil }
        if let position = entry.anchorPosition { return "Auto · from passage \(position)" }
        return "Auto"
    }
}
