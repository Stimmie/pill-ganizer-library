// Maps an openFDA drug label to the app's five sections, verbatim. Pure code, no imports.
// The SAME file lives at relay/src/label-sections.ts (the relay rewrites exactly the text the app shows);
// label-sections.test.ts fails if the two copies differ. Edit both together.
//
// Drug interactions: NLM's RxNav drug-interaction API was discontinued in January 2024, so the only
// interaction data shown is the label's own `drug_interactions` section.

export type SectionKey = 'uses' | 'side_effects' | 'drug_interactions' | 'absorption' | 'warnings';
export const SECTION_KEYS: SectionKey[] = ['uses', 'side_effects', 'drug_interactions', 'absorption', 'warnings'];

/** openFDA label fields are arrays of strings; openfda metadata is arrays of strings too. */
export type FdaLabel = Record<string, unknown> & {
  set_id?: string;
  effective_time?: string;
  openfda?: Record<string, string[] | undefined>;
};

/** Section text limits (characters). Warnings get a little more room so fewer are cut. */
const MAX_CHARS: Record<SectionKey, number> = {
  uses: 6000,
  side_effects: 6000,
  drug_interactions: 6000,
  absorption: 6000,
  warnings: 8000,
};

export const SHORTENED_NOTE =
  '[Shortened for this app. The full FDA label is available from the source link at the bottom of this page.]';

function field(label: FdaLabel, name: string): string | null {
  const v = label[name];
  if (!Array.isArray(v)) return null;
  const text = v
    .filter((s): s is string => typeof s === 'string')
    .map((s) => s.trim())
    .filter(Boolean)
    .join('\n\n');
  return text || null;
}

function firstField(label: FdaLabel, names: string[]): string | null {
  for (const n of names) {
    const t = field(label, n);
    if (t) return t;
  }
  return null;
}

function combine(label: FdaLabel, names: string[]): string | null {
  const parts = names.map((n) => field(label, n)).filter((t): t is string => !!t);
  return parts.length ? parts.join('\n\n') : null;
}

/** Trim to `max` characters on a sentence boundary, appending a clear "shortened" note. */
export function trimOnSentence(text: string, max: number): string {
  if (text.length <= max) return text;
  const slice = text.slice(0, max);
  // Last sentence end (., !, ? followed by whitespace) in the slice.
  const re = /[.!?](?=\s)/g;
  let cut = -1;
  for (let m = re.exec(slice); m; m = re.exec(slice)) cut = m.index + 1;
  const kept = cut > max * 0.5 ? slice.slice(0, cut) : slice.slice(0, slice.lastIndexOf(' ') > 0 ? slice.lastIndexOf(' ') : max) + ' …';
  return `${kept.trim()}\n\n${SHORTENED_NOTE}`;
}

/** Verbatim label text for each app section (null when the label has no such section). */
export function mapSections(label: FdaLabel): Record<SectionKey, string | null> {
  const raw: Record<SectionKey, string | null> = {
    // Prescription labels use indications_and_usage; OTC "Drug Facts" labels use purpose / uses.
    uses: firstField(label, ['indications_and_usage', 'purpose']),
    side_effects: field(label, 'adverse_reactions'),
    drug_interactions: field(label, 'drug_interactions'),
    absorption: firstField(label, ['pharmacokinetics', 'clinical_pharmacology']),
    // Boxed warning first, then the rest. OTC labels use do_not_use / ask_doctor / stop_use.
    warnings: combine(label, [
      'boxed_warning',
      'warnings_and_cautions',
      'warnings',
      'do_not_use',
      'ask_doctor',
      'ask_doctor_or_pharmacist',
      'stop_use',
    ]),
  };
  const out = {} as Record<SectionKey, string | null>;
  for (const k of SECTION_KEYS) out[k] = raw[k] ? trimOnSentence(raw[k]!, MAX_CHARS[k]) : null;
  return out;
}

/** How many of the app's sections a label actually has. Some SPL records in openFDA miss whole sections. */
export function completeness(label: FdaLabel): number {
  const s = mapSections(label);
  return SECTION_KEYS.filter((k) => s[k]).length;
}

/** The label's set id (top level, or the openfda copy). */
export function labelSetId(label: FdaLabel): string | null {
  const id = label.set_id ?? label.openfda?.spl_set_id?.[0];
  return typeof id === 'string' && id ? id : null;
}

/** set_id format check (a UUID); used before putting one in a query. */
export function isSetId(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

/** openFDA effective_time format check ("YYYYMMDD"). */
export function isEffectiveTime(v: unknown): v is string {
  return typeof v === 'string' && /^\d{8}$/.test(v);
}

/** openFDA phrase search: spaces become +, the phrase is double-quoted. */
export function quote(v: string): string {
  return `"${encodeURIComponent(v.replace(/"/g, '')).replace(/%20/g, '+')}"`;
}

export const OPENFDA_LABEL_URL = 'https://api.fda.gov/drug/label.json';

export function labelQueryUrl(search: string, limit = 1): string {
  return `${OPENFDA_LABEL_URL}?search=${search}&limit=${limit}`;
}

/** Public openFDA URL for exactly one label version. */
export function labelUrlBySetId(setId: string): string {
  return labelQueryUrl(`set_id:${quote(setId)}`);
}
