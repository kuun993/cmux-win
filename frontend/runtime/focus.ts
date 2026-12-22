export function trapTab(container: HTMLElement, event: KeyboardEvent) {
  if (event.key !== 'Tab') return;
  const selector = 'button, input, select, textarea, summary, a[href], [tabindex="0"]';
  const targets = Array.from(container.querySelectorAll<HTMLElement>(selector))
    .filter(el => !el.matches(':disabled, [tabindex="-1"]') && el.getClientRects().length);
  const first = targets[0];
  const last = targets.at(-1);
  if (!container.contains(document.activeElement) || event.target === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}
