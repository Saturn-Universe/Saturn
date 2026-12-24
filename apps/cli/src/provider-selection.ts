export function toggleModel(checked: Set<string>, id: string) {
  if (!checked.delete(id)) checked.add(id);
}

// Enter can quickly add a single model, but clearing an existing selection
// must never implicitly replace every configured model with the cursor row.
export function selectedModels(checked: ReadonlySet<string>, cursor: string | undefined, editing: boolean) {
  return checked.size || editing || !cursor ? [...checked] : [cursor];
}
