import Foundation
import Testing
@testable import Draft_Zero

/// Engine turns add agent and cache fields to the cost payloads; the app must keep decoding them.
struct EngineCostDecodingTests {
    @Test func workspaceWithAgentSpend() throws {
        let payload = try FixtureLoader.decode(WorkspacePayload.self, from: "engine-cost-workspace.json")
        let spend = try #require(payload.costProfile.perEntry.first { $0.entryId == "entry-mer-2" })
        // perEntry now carries narrator plus agent rounds for an engine passage.
        #expect(spend.costUsd == "0.030400000000")
        #expect(payload.story.entries.contains { $0.id == "entry-mer-2" })
    }

    @Test func usageWithCacheWrites() throws {
        let payload = try FixtureLoader.decode(UsagePayload.self, from: "engine-cost-usage.json")
        #expect(payload.byModel.contains { $0.modelId == "anthropic/claude-haiku-5.5" })
    }
}
