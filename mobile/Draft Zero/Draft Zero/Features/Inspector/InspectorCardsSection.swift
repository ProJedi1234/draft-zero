import SwiftUI

struct InspectorCardsSection: View {
    let controls: CardsControls
    let defaultInstructions: String
    let isKeyboardUp: Bool

    var body: some View {
        @Bindable var enabled = controls.enabled
        Section {
            Toggle("Auto-cards", isOn: $enabled.value)
                .disabled(enabled.isSaving)
        }
        if enabled.value {
            InspectorProseSection(
                title: "Auto-card instructions", placeholder: placeholder,
                footer: "", lines: 3...10, field: controls.instructions, isKeyboardUp: isKeyboardUp
            )
            .onChange(of: controls.instructions.value, limitInstructions)
        }
    }

    private var placeholder: String {
        defaultInstructions.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "What should auto-cards keep track of?"
            : defaultInstructions
    }

    private func limitInstructions() {
        let value = controls.instructions.value
        let limit = StoryFeatures.Cards.instructionsLimit
        if value.utf16.count > limit { controls.instructions.value = WorldText.limited(value, to: limit) }
    }
}
