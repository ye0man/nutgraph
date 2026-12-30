/**
 * Is this project switched off in the key? `hidden` holds the kinds ("wallet")
 * and line types ("behind") that are off; the two never share a name.
 *
 * A project nothing hangs off goes when either its kind or its line is off. A
 * hub is judged by its line alone, and stays for as long as anything on it does,
 * so nothing is left hanging in the air. Core libraries are what the map is
 * built around, so as hubs they always stay.
 */
export function isOff(n, hidden, kids) {
  if (n._leaf) return hidden.has(n.type) || hidden.has(n._ink);
  return n.type !== "core_lib" && hidden.has(n._ink) && kids.get(n.id).every((k) => isOff(k, hidden, kids));
}
