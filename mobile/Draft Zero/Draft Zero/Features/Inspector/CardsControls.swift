import Foundation

struct CardsControls {
    let enabled: AutosavingField<Bool>
    let instructions: AutosavingField<String>

    init(workspace: StoryWorkspace, story: Story) {
        enabled = AutosavingField(
            story.features?.cards?.enabled ?? false, version: story.updatedAt, debounce: .zero, onFailure: .revert,
            read: { [weak workspace] in
                workspace?.story.map { ($0.features?.cards?.enabled ?? false, $0.updatedAt) }
            },
            persist: { [weak workspace] enabled in
                await workspace?.updateMeta(Self.patch(["enabled": .bool(enabled)])) ?? false
            }
        )
        instructions = AutosavingField(
            story.features?.cards?.instructions ?? "", version: story.updatedAt, onFailure: .keepEdit,
            read: { [weak workspace] in
                workspace?.story.map { ($0.features?.cards?.instructions ?? "", $0.updatedAt) }
            },
            persist: { [weak workspace] text in
                await workspace?.updateMeta(Self.patch(["instructions": .string(text)])) ?? false
            }
        )
    }

    func apply() {
        enabled.pull()
        instructions.pull()
    }

    func flush() async {
        await enabled.flush()
        await instructions.flush()
    }

    static func patch(_ fields: JSONObject) -> JSONObject {
        ["features": .object(["cards": .object(fields)])]
    }
}
