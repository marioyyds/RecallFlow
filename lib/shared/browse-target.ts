// Ignore layout shifts but bind the action to the original document, URL and control.
export function targetIdentity(documentTime: number, url: string, el: any) {
  return JSON.stringify([documentTime, url, el.ref, el.tag, el.type, el.role, el.label,
    el.formLabel, el.name, el.placeholder, el.href, el.selector, el.disabled, el.valuePresent,
    el.selectedIndex, el.selectedLabel, el.checked, el.expanded, el.targetRevision]);
}
