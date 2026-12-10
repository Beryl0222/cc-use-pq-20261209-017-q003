export function canonical(value: unknown, depth = 0): string {
  if (depth > 48) {
    throw new Error("output value exceeds supported depth");
  }
  if (Array.isArray(value)) {
    return "[" + value.map(v => canonical(v, depth + 1)).join(",") + "]";
  }
  if (value && typeof value === "object") {
    const rows = Object.entries(value as Record<string, unknown>)
      .sort(([first], [next]) => first < next ? -1 : first > next ? 1 : 0);
    return "{" + rows.map(([k, v]) => JSON.stringify(k) + ":" + canonical(v, depth + 1)).join(",") + "}";
  }
  const scalar = JSON.stringify(value);
  if (typeof scalar !== "string") {
    throw new Error("unsupported manifest value");
  }
  return scalar;
}
