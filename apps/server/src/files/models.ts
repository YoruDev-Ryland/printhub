/**
 * Bambu `printer_model` display name → the slicer `printer_model_id`s that may print on it
 * (Bambu Studio machine profiles' `model_id`, plus the `compatible_machine` pairs O1C↔O1C2 and O1D↔O1E).
 */
export const BAMBU_MODEL_IDS: Record<string, readonly string[]> = {
  'Bambu Lab H2C': ['O1C2', 'O1C'],
  'Bambu Lab H2D': ['O1D', 'O1E'],
  'Bambu Lab H2D Pro': ['O1E', 'O1D'],
  'Bambu Lab H2S': ['O1S'],
  'Bambu Lab P2S': ['N7'],
  'Bambu Lab X2D': ['N6'],
  'Bambu Lab H3C': ['N10'],
  'Bambu Lab P3C': ['N11'],
  'Bambu Lab P1S': ['C12'],
  'Bambu Lab P1P': ['C11'],
  'Bambu Lab A1': ['N2S'],
  'Bambu Lab A1 mini': ['N1'],
  'Bambu Lab A2L': ['N9'],
  'Bambu Lab X1 Carbon': ['BL-P001'],
  'Bambu Lab X1': ['BL-P002'],
  'Bambu Lab X1E': ['C13'],
};

/** Trim, collapse whitespace, lower case: "  Bambu Lab  H2C" and "bambu lab h2c" are the same model. */
export function normalizeModel(s: string): string {
  return s.trim().replace(/\s+/g, ' ').toLowerCase();
}

const BY_NAME = new Map(Object.entries(BAMBU_MODEL_IDS).map(([name, ids]) => [normalizeModel(name), ids]));

/** The model ids that may print on this Bambu printer model, or undefined if it isn't a known Bambu model. */
export function bambuModelIds(printerModel: string): readonly string[] | undefined {
  return BY_NAME.get(normalizeModel(printerModel));
}

/** The display name for a model id ("O1C2" → "Bambu Lab H2C"); the first name that lists it. */
export function bambuModelName(modelId: string): string | undefined {
  return Object.entries(BAMBU_MODEL_IDS).find(([, ids]) => ids[0] === modelId)?.[0]
    ?? Object.entries(BAMBU_MODEL_IDS).find(([, ids]) => ids.includes(modelId))?.[0];
}
