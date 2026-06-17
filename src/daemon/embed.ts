export async function embed(
  endpoint: string,
  model: string,
  text: string,
): Promise<number[]> {
  // Cap input so we never exceed the embed model's context window (it 500s).
  const prompt = text.length > 6000 ? text.slice(-6000) : text;
  const res = await fetch(`${endpoint}/api/embeddings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, prompt }),
  });
  if (!res.ok) {
    throw new Error(`ollama embed ${res.status}: ${await res.text()}`);
  }
  const data = (await res.json()) as { embedding?: number[] };
  if (!data.embedding) throw new Error("ollama embed: no embedding returned");
  return data.embedding;
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
