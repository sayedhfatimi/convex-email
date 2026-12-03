const MAX_REFERENCES = 20;

export function generateMessageId(domain: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return `<${hex}@${domain}>`;
}

export function buildReferences(parent: {
  rfcMessageId: string;
  references: string[];
}): string[] {
  // De-duplicate keeping the LAST occurrence, so the parent id is always last.
  const all = [...parent.references, parent.rfcMessageId];
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (let i = all.length - 1; i >= 0; i--) {
    const id = all[i] as string;
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  return ordered.reverse().slice(-MAX_REFERENCES);
}
