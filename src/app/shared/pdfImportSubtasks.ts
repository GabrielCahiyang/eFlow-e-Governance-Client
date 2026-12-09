import { normalizedWorkName } from './workNames';

const MAX_PDF_IMPORT_SUBTASKS = 3;

export function selectPdfImportSubtasks<T extends string | { title: string }>(
  taskTitle: string,
  suggestions: readonly T[],
): T[] {
  const seen = new Set([normalizedWorkName(taskTitle)]);
  return suggestions.filter((suggestion) => {
    const name = normalizedWorkName(typeof suggestion === 'string' ? suggestion : suggestion.title);
    if (!name || seen.has(name)) return false;
    seen.add(name);
    return true;
  }).slice(0, MAX_PDF_IMPORT_SUBTASKS);
}
