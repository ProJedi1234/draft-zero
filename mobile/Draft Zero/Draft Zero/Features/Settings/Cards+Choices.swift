import Foundation

extension AppSettings.Cards {
    mutating func chooseModel(_ modelId: String?, in models: [OpenRouterModel]) {
        guard modelId != self.modelId else { return }
        self.modelId = modelId
        providerTag = nil
        thinking = ModelCatalog.levelForModel(models.first { $0.id == modelId }?.reasoning, current: thinking)
    }

    mutating func setEnabled(_ enabled: Bool, for category: LorebookCategory) {
        var disabled = Set(disabledCategories)
        if enabled { disabled.remove(category) } else { disabled.insert(category) }
        disabledCategories = LorebookCategory.allCases.filter(disabled.contains)
    }
}
