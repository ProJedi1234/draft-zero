import SwiftUI

struct CardsSection: View {
    @Bindable var editor: AutosavedValue<AppSettings.Cards>
    let summarizerModelId: String
    let models: [OpenRouterModel]
    let requireZdr: Bool
    let policies: AccountZdrPolicies

    @State private var endpoints = ModelEndpointsLoader()

    var body: some View {
        Section {
            SettingSlider(
                "Passages between updates",
                value: $editor.value.passagesBetweenUpdates,
                in: AppSettings.Cards.updatePace,
                readout: { $0 == 1 ? "Every passage" : "Every \(Int($0.rounded()))" },
                hint: "A new name can trigger an update sooner."
            )
            ModelChoiceRows(
                models: models,
                modelId: editor.value.modelId,
                defaultOption: ModelDefaultOption(title: "Same as summarizer", modelId: summarizerModelId),
                providerTag: editor.value.providerTag,
                thinking: $editor.value.thinking,
                zdr: $editor.value.zdr,
                requireZdr: requireZdr,
                policies: policies,
                endpoints: endpoints,
                inheritsModelSettings: true,
                onModelChange: chooseModel,
                onProviderChange: chooseProvider
            )
            TextField(
                "Default instructions", text: $editor.value.defaultInstructions,
                prompt: Text("Instructions for stories without their own"), axis: .vertical
            )
            .lineLimit(3...8)
            .accessibilityLabel("Default instructions")
            DisclosureGroup("Card types") {
                ForEach(LorebookCategory.allCases) { category in
                    Toggle(category.pluralLabel, isOn: categoryEnabled(category))
                }
            }
        } header: {
            Text("Auto-cards")
        } footer: {
            SaveErrorLabel(message: editor.error)
        }
    }

    private func chooseModel(_ modelId: String?) {
        editor.value.chooseModel(modelId, in: models)
    }

    private func chooseProvider(_ tag: String?) {
        editor.value.providerTag = tag
    }

    private func categoryEnabled(_ category: LorebookCategory) -> Binding<Bool> {
        Binding(
            get: { !editor.value.disabledCategories.contains(category) },
            set: { editor.value.setEnabled($0, for: category) }
        )
    }
}
