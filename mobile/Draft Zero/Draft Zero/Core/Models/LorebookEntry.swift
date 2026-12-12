import Foundation

/// One lorebook card, scoped to its story. Mirrors `LorebookEntry` in lib/types.ts.
nonisolated struct LorebookEntry: Codable, Sendable, Hashable, Identifiable {
    var id: String
    var storyId: String
    var name: String
    var category: LorebookCategory
    /// Keywords that activate the entry when seen in recent text.
    var keys: [String]
    var content: String
    var enabled: Bool
    var npc: Bool? = nil
    /// In context regardless of keys.
    var alwaysActive: Bool
    /// 0–100; higher survives context trimming longer.
    var priority: Int
    var createdAt: String
    var updatedAt: String
    var origin: Origin = .writer
    var autoUpdate = false
    var wholeWord = false
    var anchorEntryId: String? = nil
    var anchorPosition: Int? = nil

    enum Origin: String, Codable, Sendable {
        case writer, auto
    }
}

extension LorebookEntry {
    nonisolated init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        storyId = try container.decode(String.self, forKey: .storyId)
        name = try container.decode(String.self, forKey: .name)
        category = try container.decode(LorebookCategory.self, forKey: .category)
        keys = try container.decode([String].self, forKey: .keys)
        content = try container.decode(String.self, forKey: .content)
        enabled = try container.decode(Bool.self, forKey: .enabled)
        npc = try container.decodeIfPresent(Bool.self, forKey: .npc)
        alwaysActive = try container.decode(Bool.self, forKey: .alwaysActive)
        priority = try container.decode(Int.self, forKey: .priority)
        createdAt = try container.decode(String.self, forKey: .createdAt)
        updatedAt = try container.decode(String.self, forKey: .updatedAt)
        origin = try container.decodeIfPresent(Origin.self, forKey: .origin) ?? .writer
        autoUpdate = try container.decodeIfPresent(Bool.self, forKey: .autoUpdate) ?? false
        wholeWord = try container.decodeIfPresent(Bool.self, forKey: .wholeWord) ?? false
        anchorEntryId = try container.decodeIfPresent(String.self, forKey: .anchorEntryId)
        anchorPosition = try container.decodeIfPresent(Int.self, forKey: .anchorPosition)
    }
}
