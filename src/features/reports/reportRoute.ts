/** The report screen's route: a person, or a public group. */
export function reportHref(target: { kind: "user" | "group"; id: string }): string {
  return `/report?kind=${target.kind}&id=${encodeURIComponent(target.id)}`;
}
