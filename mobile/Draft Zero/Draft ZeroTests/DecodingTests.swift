import Foundation
import Testing
@testable import Draft_Zero

/// Every payload the app reads, decoded from a verbatim server response.
struct DecodingTests {
    @Test func automaticCardsFromServer() throws {
        let settings = try FixtureLoader.decode(SettingsPayload.self, from: "auto-cards-settings.json")
        let workspace = try FixtureLoader.decode(WorkspacePayload.self, from: "auto-cards-workspace.json")
        let partition = try FixtureLoader.decode(LorebookPartition.self, from: "auto-cards-lore.json")
        #expect(settings.settings.cards?.passagesBetweenUpdates == 1)
        #expect(workspace.cardsDefaultInstructions == settings.settings.cards?.defaultInstructions)
        #expect(workspace.story.features?.cards?.enabled == true)
        #expect(workspace.lorebookEntries == partition.rows.map(\.row))
        let keeper = try #require(workspace.lorebookEntries.first { $0.name == "Mara Vale" })
        #expect(keeper.origin == .auto && keeper.autoUpdate && keeper.wholeWord)
        #expect(keeper.anchorPosition == 1)
        #expect(keeper.content.contains("cartographer"))
    }

    @Test func workspacePayload() throws {
        let payload = try FixtureLoader.decode(WorkspacePayload.self, from: "workspace.json")
        #expect(!payload.story.entries.isEmpty)
        #expect(!payload.story.images.isEmpty)
        #expect(!payload.models.isEmpty)
        #expect(!payload.lorebookEntries.isEmpty)
        #expect(payload.story.settings.contextWindow > 0)
        let image = try #require(payload.story.images.first)
        #expect(image.takes.count == image.imageCount)
    }

    @Test func settingsPayload() throws {
        let payload = try FixtureLoader.decode(SettingsPayload.self, from: "settings.json")
        #expect(!payload.profiles.isEmpty)
        #expect(payload.settings.defaultProfileId != nil)
    }

    @Test func settingsPayloadWithLocalModels() throws {
        let payload = try FixtureLoader.decode(SettingsPayload.self, from: "settings.json")
        let local = payload.models.filter { $0.local != nil }
        #expect(!local.isEmpty)
        #expect(local.allSatisfy { $0.id.hasPrefix(LocalModels.idPrefix) && $0.zdr })
        #expect(payload.localModels?.host == "metis")
        #expect(payload.decisionModels?.contains { $0.id == BuiltInModels.atmosphereDecision } == true)
    }

    /// A server from before local models omits every new field, and still decodes.
    @Test func settingsPayloadFromAnOlderServer() throws {
        let payload = try FixtureLoader.decode(SettingsPayload.self, from: "settings-before-local-models.json")
        #expect(payload.decisionModels == nil)
        #expect(payload.localModels == nil)
        #expect(payload.settings.atmosphere.decisionModelId == nil)
        #expect(payload.settings.cards == nil)
        #expect(payload.models.allSatisfy { $0.local == nil })
    }

    @Test func usagePayload() throws {
        let payload = try FixtureLoader.decode(UsagePayload.self, from: "usage.json")
        #expect(payload.bars.count == payload.windowDays)
    }

    @Test func galleryAndLibrary() throws {
        struct Gallery: Decodable { var images: [GalleryImage] }
        let gallery = try FixtureLoader.decode(Gallery.self, from: "gallery.json")
        #expect(!gallery.images.isEmpty)
        // The server omits `missing` for a picture whose file exists.
        #expect(gallery.images.allSatisfy { $0.missing == nil })
        let library = try FixtureLoader.decode(LibraryPayload.self, from: "library.json")
        #expect(!library.excerpts.isEmpty)
    }

    @Test func storySnapshots() throws {
        let full = try FixtureLoader.decode(StorySnapshot.self, from: "snapshot-full.json")
        #expect(full.mode == "full")
        #expect(!full.records.isEmpty)
        let delta = try FixtureLoader.decode(StorySnapshot.self, from: "snapshot-delta.json")
        #expect(delta.mode == "delta")
        #expect(delta.allIds?.isEmpty == false)
    }

    @Test func lorebookPartition() throws {
        let partition = try FixtureLoader.decode(LorebookPartition.self, from: "lorebook.json")
        #expect(partition.rows.count == 2)
    }

    @Test func draftRead() throws {
        let draft = try FixtureLoader.decode(DraftRead.self, from: "draft.json")
        #expect(!draft.version.isEmpty)
    }

    @Test func serviceEnvelopes() throws {
        let context = try FixtureLoader.decode(ServiceEnvelope<EntryContext?>.self, from: "entry-context.json")
        #expect(context.ok)
        let composed = try #require(context.data??.context)
        #expect(composed.approxTokens > 0)

        let older = try FixtureLoader.decode(ServiceEnvelope<OlderEntriesPage>.self, from: "older-entries.json")
        #expect(older.data?.entries.isEmpty == false)

        let endpoints = try FixtureLoader.decode(ServiceEnvelope<[ModelEndpoint]>.self, from: "endpoints.json")
        #expect(endpoints.data?.isEmpty == false)

        let zdr = try FixtureLoader.decode(ServiceEnvelope<[String: AccountZdrPolicy]>.self, from: "zdr.json")
        #expect(zdr.data?.count == 5)
    }

    @Test func serviceFailureEnvelope() throws {
        let body = Data(#"{"ok":false,"code":"conflict","error":"A generation is already running."}"#.utf8)
        let envelope = try JSONDecoder().decode(ServiceEnvelope<JSONValue>.self, from: body)
        #expect(!envelope.ok)
        #expect(envelope.code == "conflict")
        #expect(envelope.error == "A generation is already running.")
    }

    @Test func nullDataEnvelope() throws {
        let body = Data(#"{"ok":true,"data":null}"#.utf8)
        let envelope = try JSONDecoder().decode(ServiceEnvelope<HistoryMove?>.self, from: body)
        #expect(envelope.ok)
        #expect(envelope.data != nil)
        #expect(envelope.data?.map(\.summary) == nil)
    }

    @Test func legacyCategoryReadsAsConcept() throws {
        let body = Data(#"{"id":"a","storyId":"s","name":"N","category":"spell","keys":[],"content":"","enabled":true,"alwaysActive":false,"priority":50,"createdAt":"x","updatedAt":"x"}"#.utf8)
        let entry = try JSONDecoder().decode(LorebookEntry.self, from: body)
        #expect(entry.category == .concept)
        #expect(entry.origin == .writer)
        #expect(!entry.autoUpdate && !entry.wholeWord)
        #expect(entry.anchorEntryId == nil && entry.anchorPosition == nil)
    }

    @Test func autoCardSyncCarriesOriginSwitchesAndAnchor() throws {
        let body = Data("""
        {"type":"entity","op":"upsert","entity":"lorebook-entry","id":"a","storyId":"s","version":"v2","origin":null,
         "data":{"id":"a","storyId":"s","name":"Eve","category":"character","keys":["Eve"],"content":"A writer.",
                 "enabled":true,"alwaysActive":false,"priority":40,"createdAt":"v1","updatedAt":"v2",
                 "origin":"auto","autoUpdate":true,"wholeWord":true,"anchorEntryId":"e","anchorPosition":0}}
        """.utf8)
        let event = try JSONDecoder().decode(SyncWireEvent.self, from: body)
        guard case .entity(let entity) = event, case .lorebookEntry(let card) = entity.payload else {
            Issue.record("Expected a lorebook upsert.")
            return
        }
        #expect(card.origin == .auto)
        #expect(card.autoUpdate && card.wholeWord)
        #expect(card.anchorEntryId == "e" && card.anchorPosition == 0)
        #expect(LorebookOriginBadge.title(for: card) == "Auto · from passage 0")
    }

    @Test func cardsStoppedAndCoveredChangeDecode() throws {
        let stopped = Data(#"{"type":"cards-stopped","storyId":"s"}"#.utf8)
        let event = try JSONDecoder().decode(SyncWireEvent.self, from: stopped)
        guard case .cardsStopped(let storyId) = event else {
            Issue.record("Expected a cards-stopped notice.")
            return
        }
        #expect(storyId == "s")

        let change = Data(#"{"type":"change","storyId":"s","covered":true,"entities":["lorebook-entry"]}"#.utf8)
        let coveredEvent = try JSONDecoder().decode(SyncWireEvent.self, from: change)
        guard case .change(let changed, let covered, let entities) = coveredEvent else {
            Issue.record("Expected a covered change.")
            return
        }
        #expect(changed == "s" && covered && entities == ["lorebook-entry"])
    }

    @Test func cardsAndWorldDecodeTogether() throws {
        let body = Data(#"{"world":{"enabled":true,"pacing":"Slow"},"cards":{"enabled":true,"instructions":"Follow Eve."}}"#.utf8)
        let features = try JSONDecoder().decode(StoryFeatures.self, from: body)
        #expect(features.world?.pacing == "Slow")
        #expect(features.cards?.enabled == true)
        #expect(features.cards?.instructions == "Follow Eve.")
    }
}
