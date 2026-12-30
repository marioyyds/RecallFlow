export function hashValue(value: unknown): string {
  const text = typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

export function actionKey(step: { op: string; label: string; value?: unknown; checked?: unknown }): string {
  return (
    step.op +
    '|' +
    step.label +
    '|' +
    hashValue(step.op === 'check' ? (step.checked ?? step.value) : step.value)
  );
}


type Step = Parameters<typeof actionKey>[0];

// Keep one definition of outstanding work for local, model, and resumed execution.
export function trackSteps<T extends Step>(steps: T[], verified: Set<string>) {
  const entries = steps.map(step => ({ step, key: actionKey(step) }));
  const done = () => entries.every(entry => verified.has(entry.key));
  return {
    done,
    next: () => entries.find(entry => !verified.has(entry.key))?.step,
    pending: () => entries.filter(entry => !verified.has(entry.key))
      .map(({step}) => [step.op, step.label]),
    confirm: (step: Step) => verified.add(actionKey(step)),
  };
}
