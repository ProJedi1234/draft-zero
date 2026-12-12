import Foundation

nonisolated struct StoryFeatures: Codable, Sendable, Hashable {
    struct World: Codable, Sendable, Hashable {
        var enabled: Bool
        var pacing: String
    }

    struct Cards: Codable, Sendable, Hashable {
        static let instructionsLimit = 2000

        var enabled: Bool
        var instructions: String
    }

    var world: World?
    var cards: Cards?
}
