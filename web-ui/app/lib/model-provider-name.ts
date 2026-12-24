type Provider = { name: string; models: { id: string }[] };

// Share a lookup across message rows for each immutable settings snapshot.
const indexes = new WeakMap<Provider[], Map<string, string | null>>();

export function modelProviderName(providers: Provider[], id: string) {
  let names = indexes.get(providers);
  if (!names) {
    names = new Map();
    for (const provider of providers) {
      for (const model of provider.models) {
        // Ambiguous IDs must not silently resolve to the first provider.
        names.set(model.id, names.has(model.id) ? null : provider.name);
      }
    }
    indexes.set(providers, names);
  }
  return names.get(id);
}
